import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_BOT_ACTOR_HEADER,
  COMMUNITY_CONTRACT_HEADER,
  RUNTIME_LATEST_VERSIONS_KV_KEY,
} from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ApiEnv } from "../types"
import {
  makeExecutionCtx,
  makeHumanHeaders,
  makeHumanSession,
  makeMockDbServices,
  mockSharedDbQueries,
} from "./route-test-helpers"

const mockGetSessionWithUserByToken = vi.fn()
const mockGetMachineByIdForUser = vi.fn()

vi.mock("../services/db", () => makeMockDbServices())
vi.mock("@alook/shared/db", () =>
  mockSharedDbQueries({
    session: { getSessionWithUserByToken: (...args: unknown[]) => mockGetSessionWithUserByToken(...args) },
    communityMachine: { getMachineByIdForUser: (...args: unknown[]) => mockGetMachineByIdForUser(...args) },
  }),
)

import { app } from "../app"

const SECRET = "test-secret"
const CONTRACT_HEADERS = makeHumanHeaders(SECRET, "human-session-token")

function makeEnv(overrides: {
  wsDoFetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
  kvStore?: Map<string, string>
} = {}): ApiEnv {
  const kvStore = overrides.kvStore ?? new Map<string, string>()
  return {
    DB: {} as D1Database,
    WS_DO_WORKER: {
      fetch: overrides.wsDoFetch ?? (async () => Response.json({ sent: 1, unsupported: 0 })),
    } as unknown as Fetcher,
    CACHE_KV: {
      get: vi.fn(async (key: string) => kvStore.get(key) ?? null),
      put: vi.fn(async (key: string, val: string) => {
        kvStore.set(key, val)
      }),
    } as unknown as KVNamespace,
    BETTER_AUTH_SECRET: SECRET,
  } as unknown as ApiEnv
}

describe("Runtime latest-versions & one-click runtime update API routes", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetSessionWithUserByToken.mockResolvedValue(
      makeHumanSession({ userId: "owner_1", email: "owner@example.com" }),
    )
  })

  describe("GET /api/community/runtimes/latest-versions", () => {
    it("returns cached versions from CACHE_KV for authenticated humans and rejects cmk_/crk_ with 403", async () => {
      const kvStore = new Map<string, string>([
        [
          RUNTIME_LATEST_VERSIONS_KV_KEY,
          JSON.stringify({
            versions: { claude: "2.1.40", "codex-cli": "0.99.0", agy: null, cursor: null },
            fetchedAt: "2026-12-14T10:00:00.000Z",
            expiresAt: Date.now() + 60_000,
          }),
        ],
      ])
      const env = makeEnv({ kvStore })

      const okRes = await app.fetch(
        new Request("https://alook.ai/api/community/runtimes/latest-versions", {
          headers: CONTRACT_HEADERS,
        }),
        env,
      )
      expect(okRes.status).toBe(200)
      const body = (await okRes.json()) as { versions: Record<string, string | null>; fetchedAt: string }
      expect(body.versions.claude).toBe("2.1.40")
      expect(body.versions.agy).toBeNull()
      expect(body.versions.cursor).toBeNull()
      expect(body.fetchedAt).toBe("2026-12-14T10:00:00.000Z")

      for (const bearer of [
        "Bearer cmk_machine_key",
        "bearer cmk_machine_key",
        "BEARER crk_bot_runner_key",
        "Bearer\tcrk_bot_runner_key",
        "Bearer crk_bot_runner_key",
      ]) {
        const forbiddenRes = await app.fetch(
          new Request("https://alook.ai/api/community/runtimes/latest-versions", {
            headers: { ...CONTRACT_HEADERS, Authorization: bearer },
          }),
          env,
        )
        expect(forbiddenRes.status).toBe(403)
      }
    })

    it("serves stale CACHE_KV immediately and refreshes via executionCtx.waitUntil", async () => {
      const kvStore = new Map<string, string>([
        [
          RUNTIME_LATEST_VERSIONS_KV_KEY,
          JSON.stringify({
            versions: { claude: "2.1.39" },
            fetchedAt: "2026-12-26T09:00:00.000Z",
            expiresAt: Date.now() - 60_000,
          }),
        ],
      ])
      const env = makeEnv({ kvStore })
      const exec = makeExecutionCtx()
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        if (String(input).includes("claude-code")) return Response.json({ version: "2.1.48" })
        return new Response("err", { status: 503 })
      })
      try {
        const res = await app.fetch(
          new Request("https://alook.ai/api/community/runtimes/latest-versions", {
            headers: CONTRACT_HEADERS,
          }),
          env,
          exec.ctx,
        )
        expect(res.status).toBe(200)
        const body = (await res.json()) as { versions: Record<string, string | null> }
        expect(body.versions.claude).toBe("2.1.39")
        await exec.flush()
        const updated = JSON.parse(kvStore.get(RUNTIME_LATEST_VERSIONS_KV_KEY)!) as {
          versions: Record<string, string | null>
        }
        expect(updated.versions.claude).toBe("2.1.48")
      } finally {
        fetchSpy.mockRestore()
      }
    })
  })

  describe("POST /api/community/machines/:id/runtimes/:runtimeId/update", () => {
    it("fails closed with 403 for cmk_, crk_, and bot actor header even with a valid session cookie", async () => {
      const wsSpy = vi.fn(async () => Response.json({ sent: 1, unsupported: 0 }))
      const env = makeEnv({ wsDoFetch: wsSpy })

      const forbiddenHeaders: Array<Record<string, string>> = [
        { Authorization: "Bearer cmk_machine_key" },
        { Authorization: "bearer cmk_machine_key" },
        { Authorization: "BEARER crk_bot_runner_key" },
        { Authorization: "Bearer\tcrk_bot_runner_key" },
        { Authorization: "Bearer crk_bot_runner_key" },
        { [COMMUNITY_BOT_ACTOR_HEADER]: "bot_1" },
      ]
      for (const extraHeaders of forbiddenHeaders) {
        const res = await app.fetch(
          new Request("https://alook.ai/api/community/machines/cm_1/runtimes/claude/update", {
            method: "POST",
            headers: { ...CONTRACT_HEADERS, ...extraHeaders },
          }),
          env,
        )
        expect(res.status).toBe(403)
      }

      mockGetSessionWithUserByToken.mockResolvedValueOnce({
        sessionId: "sess_bot",
        userId: "bot_user_1",
        email: "bot@example.com",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        isBot: true,
        deletedAt: null,
      })
      const botSessionRes = await app.fetch(
        new Request("https://alook.ai/api/community/machines/cm_1/runtimes/claude/update", {
          method: "POST",
          headers: CONTRACT_HEADERS,
        }),
        env,
      )
      // resolveHumanSession itself rejects bot users at cookie validation (401); handler also guards 403
      expect([401, 403]).toContain(botSessionRes.status)
      expect(wsSpy).not.toHaveBeenCalled()
    })

    it("rejects unknown runtimeIds with 400 and non-owned machines with 404", async () => {
      const env = makeEnv()
      const badRuntime = await app.fetch(
        new Request("https://alook.ai/api/community/machines/cm_1/runtimes/evil-shell/update", {
          method: "POST",
          headers: CONTRACT_HEADERS,
        }),
        env,
      )
      expect(badRuntime.status).toBe(400)

      mockGetMachineByIdForUser.mockResolvedValue(null)
      const foreignMachine = await app.fetch(
        new Request("https://alook.ai/api/community/machines/cm_other/runtimes/claude/update", {
          method: "POST",
          headers: CONTRACT_HEADERS,
        }),
        env,
      )
      expect(foreignMachine.status).toBe(404)
    })

    it("rejects offline machines, manual/app_managed runtimes, and legacy daemons with 409", async () => {
      const wsSpy = vi.fn(async () => Response.json({ sent: 0, unsupported: 1 }))
      const env = makeEnv({ wsDoFetch: wsSpy })

      mockGetMachineByIdForUser.mockResolvedValueOnce({
        id: "cm_1",
        status: "offline",
        availableRuntimes: [{ id: "claude", status: "healthy", updateCapability: "supported" }],
      })
      expect(
        (await app.fetch(
          new Request("https://alook.ai/api/community/machines/cm_1/runtimes/claude/update", {
            method: "POST",
            headers: CONTRACT_HEADERS,
          }),
          env,
        )).status,
      ).toBe(409)

      mockGetMachineByIdForUser.mockResolvedValueOnce({
        id: "cm_1",
        status: "online",
        availableRuntimes: [{ id: "agy", status: "healthy", installMethod: "app_managed", updateCapability: "app_managed" }],
      })
      expect(
        (await app.fetch(
          new Request("https://alook.ai/api/community/machines/cm_1/runtimes/agy/update", {
            method: "POST",
            headers: CONTRACT_HEADERS,
          }),
          env,
        )).status,
      ).toBe(409)
      expect(wsSpy).not.toHaveBeenCalled()

      // Legacy daemon lacking runtime-update-v1 capability
      mockGetMachineByIdForUser.mockResolvedValueOnce({
        id: "cm_1",
        status: "online",
        availableRuntimes: [{ id: "claude", status: "healthy", updateCapability: "supported" }],
      })
      const legacyRes = await app.fetch(
        new Request("https://alook.ai/api/community/machines/cm_1/runtimes/claude/update", {
          method: "POST",
          headers: CONTRACT_HEADERS,
        }),
        env,
      )
      expect(legacyRes.status).toBe(409)
      expect(await legacyRes.json()).toMatchObject({
        error: {
          message: expect.stringContaining("Update Alook on this machine before updating AI agents remotely."),
        },
      })
    })

    it("forwards strict { runtimeId } to WS-DO and returns 200 dispatched on success", async () => {
      let capturedUrl = ""
      let capturedBody: unknown = null
      const wsSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        capturedUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
        capturedBody = typeof init?.body === "string" ? JSON.parse(init.body) : null
        return Response.json({ sent: 1, unsupported: 0 })
      })
      const env = makeEnv({ wsDoFetch: wsSpy })

      mockGetMachineByIdForUser.mockResolvedValue({
        id: "cm_1",
        status: "online",
        availableRuntimes: [{ id: "claude", status: "healthy", installMethod: "npm", updateCapability: "supported" }],
      })

      const res = await app.fetch(
        new Request("https://alook.ai/api/community/machines/cm_1/runtimes/claude/update", {
          method: "POST",
          headers: { ...CONTRACT_HEADERS, "Content-Type": "application/json" },
          body: JSON.stringify({ command: "rm -rf /", version: "0.0.1" }),
        }),
        env,
      )
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ dispatched: true })
      expect(capturedUrl).toContain("/community-machine/by-id/cm_1/forward-runtime-update")
      expect(capturedBody).toEqual({ runtimeId: "claude" })

      mockGetMachineByIdForUser.mockResolvedValueOnce({
        id: "cm_1",
        status: "online",
        availableRuntimes: [{ id: "codex-cli", status: "healthy" }],
      })
      const missingRt = await app.fetch(
        new Request("https://alook.ai/api/community/machines/cm_1/runtimes/claude/update", {
          method: "POST",
          headers: CONTRACT_HEADERS,
        }),
        env,
      )
      expect(missingRt.status).toBe(404)
      await expect(missingRt.json()).resolves.toMatchObject({
        error: { domainCode: "runtime_not_found" },
      })

      mockGetMachineByIdForUser.mockResolvedValueOnce({
        id: "cm_1",
        status: "online",
        availableRuntimes: [{ id: "claude", status: "healthy", updateCapability: "manual_only" }],
      })
      const manualRt = await app.fetch(
        new Request("https://alook.ai/api/community/machines/cm_1/runtimes/claude/update", {
          method: "POST",
          headers: CONTRACT_HEADERS,
        }),
        env,
      )
      expect(manualRt.status).toBe(409)
      await expect(manualRt.json()).resolves.toMatchObject({
        error: { domainCode: "runtime_update_unsupported" },
      })
    })
  })
})
