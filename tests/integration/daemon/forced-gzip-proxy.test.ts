/**
 * Real-infra forced-gzip reverse-proxy regression (Issue #3164 / PR #3166).
 *
 * Sits a local HTTP reverse proxy in front of real `APP_URL` and gzips
 * uncompressed JSON responses even when callers send `accept-encoding: identity`.
 * Verifies `createDaemon({ useProxyUpstreamPool: true })` decodes forced-gzip
 * JIT `inbox/pull` responses via `proxy.fetchUpstream`, delivers the message,
 * and advances `readSeq` on the real server alongside `daemon.proxyUrl` reads.
 */
import * as fs from "node:fs"
import * as http from "node:http"
import * as https from "node:https"
import * as os from "node:os"
import * as path from "node:path"
import { gzipSync } from "node:zlib"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import { WebSocket } from "ws"
import { cleanupTestData, seedTestData, sessionRequest, signIn, type TestSeed } from "@alook/test-utils"
import { createProxyServerApi } from "../../../src/daemon/src/cli/proxy-server-api"
import { createDaemon } from "../../../src/daemon/src/daemon/create-daemon"
import type { DaemonAgentSession, SessionFactory } from "../../../src/daemon/src/manager/index"
import { fakeDriver, fakeSession, stubLogger } from "../../../src/daemon/src/test-utils/daemon-test-harness"
import {
  assertResOk,
  cleanupPairedBot,
  nanoid,
  seedPairedBot,
  waitForAsync,
  waitForMachineOnline,
  type DaemonItFixture,
} from "./seed-helpers"

const APP_URL = process.env.APP_URL ?? "http://localhost:3000"
const WS_DO_URL = process.env.WS_DO_URL ?? "ws://localhost:8789"
const TEST_DAEMON_VERSION = "0.1.7"

interface ObservedProxyRequest {
  method: string
  pathname: string
  acceptEncoding: string | undefined
  status: number
  forcedGzip: boolean
}

async function startForcedGzipReverseProxy(upstreamBaseUrl: string) {
  const upstream = new URL(upstreamBaseUrl)
  const client = upstream.protocol === "https:" ? https : http
  const observed: ObservedProxyRequest[] = []

  const server = http.createServer((req, res) => {
    req.on("error", () => { res.destroy() })
    const reqChunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => reqChunks.push(chunk))
    req.on("end", () => {
      const reqBody = Buffer.concat(reqChunks)
      const method = req.method ?? "GET"
      const rawUrl = req.url ?? "/"
      const pathname = new URL(rawUrl, "http://127.0.0.1").pathname
      const clientAcceptEncoding = req.headers["accept-encoding"]
      const forwardHeaders: http.OutgoingHttpHeaders = { ...req.headers, "accept-encoding": "identity" }
      for (const h of ["host", "connection", "keep-alive", "transfer-encoding"]) delete forwardHeaders[h]
      if (reqBody.byteLength > 0) forwardHeaders["content-length"] = String(reqBody.byteLength)
      else delete forwardHeaders["content-length"]

      const fail502 = (err: Error) => {
        if (res.destroyed || res.writableEnded) return
        if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: err.message }))
      }

      const upstreamReq = client.request(
        {
          protocol: upstream.protocol,
          hostname: upstream.hostname,
          port: upstream.port || (upstream.protocol === "https:" ? 443 : 80),
          method,
          path: rawUrl,
          headers: forwardHeaders,
        },
        (upstreamRes) => {
          const resChunks: Buffer[] = []
          upstreamRes.on("data", (chunk: Buffer) => resChunks.push(chunk))
          upstreamRes.on("end", () => {
            const rawBody = Buffer.concat(resChunks)
            const status = upstreamRes.statusCode ?? 502
            const contentType = String(upstreamRes.headers["content-type"] ?? "")
            const existingEncoding = String(upstreamRes.headers["content-encoding"] ?? "").trim().toLowerCase()
            const hasBody = method !== "HEAD" && status !== 204 && status !== 304
            const isJson = contentType.includes("application/json") && hasBody && rawBody.byteLength > 0

            const outHeaders: http.OutgoingHttpHeaders = { ...upstreamRes.headers }
            for (const h of ["transfer-encoding", "connection", "keep-alive"]) delete outHeaders[h]

            let wireBody = rawBody
            let forcedGzip = false
            if (isJson && (existingEncoding === "" || existingEncoding === "identity")) {
              wireBody = gzipSync(rawBody)
              outHeaders["content-encoding"] = "gzip"
              delete outHeaders["etag"]
              forcedGzip = true
            } else if (isJson && existingEncoding === "gzip") {
              forcedGzip = true
            }
            if (hasBody) outHeaders["content-length"] = String(wireBody.byteLength)
            else delete outHeaders["content-length"]

            observed.push({
              method,
              pathname,
              acceptEncoding: Array.isArray(clientAcceptEncoding)
                ? clientAcceptEncoding.join(", ")
                : clientAcceptEncoding,
              status,
              forcedGzip,
            })
            if (res.destroyed || res.writableEnded) return
            res.writeHead(status, outHeaders)
            res.end(wireBody)
          })
          upstreamRes.on("error", fail502)
        },
      )

      upstreamReq.on("error", fail502)
      res.on("close", () => { if (!res.writableEnded) upstreamReq.destroy() })
      if (reqBody.byteLength > 0) upstreamReq.write(reqBody)
      upstreamReq.end()
    })
  })

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as { port: number }).port
  return {
    url: `http://127.0.0.1:${port}`,
    observed,
    close: async () => {
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

let seed: TestSeed
let cookie: string
let fixture: DaemonItFixture
let forcedProxy: Awaited<ReturnType<typeof startForcedGzipReverseProxy>>
const cleanups: Array<() => Promise<void> | void> = []

beforeAll(async () => {
  seed = seedTestData()
  cookie = await signIn(seed.authEmail, seed.authPassword)
  fixture = await seedPairedBot(seed, cookie)
  forcedProxy = await startForcedGzipReverseProxy(APP_URL)
}, 30_000)

afterEach(async () => {
  let firstErr: unknown
  while (cleanups.length > 0) {
    try { await cleanups.pop()!() }
    catch (err) { firstErr ??= err }
  }
  if (firstErr !== undefined) throw firstErr
})

afterAll(async () => {
  await forcedProxy?.close()
  if (fixture) cleanupPairedBot(seed, fixture)
  if (seed) cleanupTestData(seed)
})

describe("forced-gzip reverse proxy E2E against real web/API + ws-do (#3164)", () => {
  it(
    "delivers forced-gzip JIT inbox/pull via createDaemon (useProxyUpstreamPool) + ws-do wake and advances readSeq",
    async () => {
      const channelRef = `/${fixture.serverHandle}/${fixture.channelName}`
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-it-gzip-"))
      cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }))

      const deliveredPrompts: string[] = []
      let capturedVoucher: string | undefined
      let seq = 0

      const sessionFactory: SessionFactory = async ({ ctx }) => {
        fs.mkdirSync(ctx.workingDirectory, { recursive: true })
        const n = ++seq
        capturedVoucher = ctx.credentialProxy!.broker.mint(
          ctx.agentId,
          ctx.launchId ?? `launch-gzip-${n}`,
          ctx.credentialProxy!.capabilities,
          ctx.credentialProxy!.runnerKey,
        ).voucher
        return fakeSession({
          sessionInstanceId: `si-gzip-${n}`,
          immediateStart: true,
          emitOnImmediateStart: true,
          establish: true,
          closeOnStop: true,
          onStart: (msg) => { deliveredPrompts.push(msg.text) },
          onSend: (msg) => { deliveredPrompts.push(msg.text) },
        }) as unknown as DaemonAgentSession
      }

      const daemon = await createDaemon({
        machineKey: fixture.paired.credential,
        serverUrl: forcedProxy.url,
        serverWsUrl: WS_DO_URL,
        webSocketFactory: (url, headers) => new WebSocket(url, { headers }),
        useProxyUpstreamPool: true,
        daemonVersion: TEST_DAEMON_VERSION,
        workingDirectoryBase: path.join(tmpDir, "workdirs"),
        daemonDir: path.join(tmpDir, "daemon"),
        fsmTraceDir: path.join(tmpDir, "state"),
        capabilities: ["read", "send"],
        runtimeReport: [{ id: "claude", version: "1.0", status: "healthy" }],
        driverFor: () => fakeDriver("claude"),
        logger: stubLogger(),
        sessionFactory,
      })
      cleanups.push(() => daemon.stop())

      await waitForMachineOnline(fixture.paired.machineId, cookie, TEST_DAEMON_VERSION)
      await waitForAsync(async () => (
        forcedProxy.observed.some(
          (r) => r.pathname === "/api/community/daemon/bots" && r.status === 200 && r.forcedGzip,
        )
        && forcedProxy.observed.some(
          (r) => r.method === "POST" && r.pathname === "/api/community/daemon/resync-wakes" && r.status === 200,
        )
          ? true
          : undefined
      ))

      const obsBeforeWake = forcedProxy.observed.length
      const daemonText = `forced-gzip-daemon-${nanoid()}`
      const postRes = await sessionRequest(`/api/community/channels/${fixture.channelId}/messages`, cookie, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: daemonText }),
      })
      await assertResOk(postRes, "post message for createDaemon forced-gzip wake")

      await waitForAsync(
        async () => (deliveredPrompts.some((p) => p.includes(daemonText)) ? true : undefined),
        15_000,
        200,
        () => {
          const summary = forcedProxy.observed
            .slice(obsBeforeWake)
            .map((r) => `${r.method} ${r.pathname} ${r.status} gzip=${r.forcedGzip}`)
            .join(", ")
          return `deliveredPrompts=${deliveredPrompts.length} observed=[${summary}]`
        },
      )

      const jitPullObs = forcedProxy.observed
        .slice(obsBeforeWake)
        .find((r) => r.method === "POST" && r.pathname === "/api/community/users/me/inbox/pull")
      expect(jitPullObs).toMatchObject({ status: 200, acceptEncoding: "identity", forcedGzip: true })

      // Cold-spawn JIT pull omits ackPulled (keeping [ack:<beacon>] until the established
      // bot explicitly acks), and CLI calls through the daemon's own credential proxy also
      // decode forced-gzip JSON responses cleanly.
      const delivered = deliveredPrompts.find((p) => p.includes(daemonText)) ?? ""
      const ackMatch = /\[ack:([a-z0-9]+)\]/.exec(delivered)
      expect(ackMatch?.[1]).toBeTruthy()
      expect(capturedVoucher).toBeDefined()
      const daemonApi = createProxyServerApi({ proxyUrl: daemon.proxyUrl, voucher: capturedVoucher! })

      // Wait for command_accepted to commit the cold-spawn beacon before sending --ack.
      await waitForAsync(async () => {
        const remaining = await daemonApi.inboxPull({
          agentId: fixture.bot.botUserId,
          ack: ackMatch![1]!,
        })
        return remaining.messages.length === 0 ? true : undefined
      }, 5_000, 100)

      const readObsBefore = forcedProxy.observed.length
      const page = await daemonApi.read({ agentId: fixture.bot.botUserId, channel: channelRef })
      expect(page.items.some((m) => m.content.text === daemonText)).toBe(true)

      const readObs = forcedProxy.observed
        .slice(readObsBefore)
        .find((r) => r.method === "GET" && r.pathname === "/api/community/channels/resolve/messages")
      expect(readObs).toMatchObject({ status: 200, forcedGzip: true })
    },
    45_000,
  )
})
