import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER, WS_EVENTS } from "@alook/shared"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  createRouteRequester,
  makeApiEnv,
  makeExecutionCtx,
  makeHumanSession,
  makeMockDbServices,
  mockSharedDbQueries,
} from "../route-test-helpers"

const m = vi.hoisted(() => ({
  getSessionWithUserByToken: vi.fn(),
  checkRateLimit: vi.fn(),
  createOrRecoverAutoPairClaim: vi.fn(),
  exchangeAutoPairBootstrapToken: vi.fn(),
  getMachineByIdForUser: vi.fn(),
  toSummary: vi.fn(),
  hashCredential: vi.fn(),
  broadcastToUser: vi.fn(),
}))

vi.mock("../../services/db", () => makeMockDbServices())
vi.mock("../../services/rate-limit", () => ({
  checkRateLimit: (...args: unknown[]) => m.checkRateLimit(...args),
}))
vi.mock("../../services/broadcast", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../services/broadcast")>()
  return {
    ...actual,
    broadcastToUser: (...args: unknown[]) => m.broadcastToUser(...args),
  }
})
vi.mock("@alook/shared/db", () =>
  mockSharedDbQueries({
    session: { getSessionWithUserByToken: m.getSessionWithUserByToken },
    communityMachineAutoPair: {
      createOrRecoverAutoPairClaim: m.createOrRecoverAutoPairClaim,
      exchangeAutoPairBootstrapToken: m.exchangeAutoPairBootstrapToken,
    },
    communityMachine: {
      getMachineByIdForUser: m.getMachineByIdForUser,
      toSummary: m.toSummary,
      hashCredential: m.hashCredential,
    },
  }),
)

import { queries } from "@alook/shared/db"
import { app } from "../../app"
import { machineAutoPairRoutes } from "./auto-pair"

const SECRET = "auto-pair-routes-secret"
const makeEnv = () => makeApiEnv(SECRET)
const req = createRouteRequester(app, SECRET, { token: "tok_ap", makeEnv })
const directReq = createRouteRequester(machineAutoPairRoutes, SECRET, { token: "tok_ap", makeEnv })

const VALID_FP = "a".repeat(64)
const VALID_PROOF_HASH = "b".repeat(64)
const VALID_PROOF = "proof_secret_0123456789abcdef0123456789"
const VALID_BOOTSTRAP = `cmbp_${"x".repeat(32)}`

describe("POST /api/community/machines/auto-pair & /auto-pair/exchange", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    m.getSessionWithUserByToken.mockResolvedValue(
      makeHumanSession({ userId: "u_owner", email: "owner@example.test" }),
    )
    m.checkRateLimit.mockResolvedValue({ allowed: true })
    m.hashCredential.mockResolvedValue("0123456789abcdef".repeat(4))
    m.broadcastToUser.mockResolvedValue(undefined)
    m.getMachineByIdForUser.mockResolvedValue({ id: "cm_new", userId: "u_owner" })
    m.toSummary.mockReturnValue({ id: "cm_new", displayName: "Mac" })
  })

  it("enforces human auth, rate limits, and Zod validation on POST /auto-pair", async () => {
    const unauthed = await req.raw("POST", "/api/community/machines/auto-pair", {
      headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
      body: { operationId: "op_1234567890123456", deviceFingerprint: VALID_FP, recoveryProofHash: VALID_PROOF_HASH },
    })
    expect(unauthed.status).toBe(401)

    m.checkRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 42 })
    const limited = await req.human("POST", "/api/community/machines/auto-pair", {
      body: { operationId: "op_1234567890123456", deviceFingerprint: VALID_FP, recoveryProofHash: VALID_PROOF_HASH },
    })
    expect(limited.status).toBe(429)
    expect(limited.headers.get("Retry-After")).toBe("42")
    expect(limited.headers.get("Cache-Control")).toContain("no-store")

    const badJson = await req.human("POST", "/api/community/machines/auto-pair", {
      body: "{bad",
    })
    expect(badJson.status).toBe(400)

    const badPayload = await req.human("POST", "/api/community/machines/auto-pair", {
      body: { operationId: "short", deviceFingerprint: "not-hex", recoveryProofHash: "bad" },
    })
    expect(badPayload.status).toBe(400)
  })

  it("returns 201 created / 200 recovered with bootstrapToken (zero cmk_) and handles 409/503 errors", async () => {
    m.createOrRecoverAutoPairClaim.mockResolvedValueOnce({
      status: "created",
      machineId: "cm_new",
      bootstrapToken: VALID_BOOTSTRAP,
      expiresAt: "2026-12-23T04:00:00.000Z",
    })

    const created = await req.human("POST", "/api/community/machines/auto-pair", {
      body: {
        operationId: "op_1234567890123456",
        deviceFingerprint: VALID_FP,
        recoveryProofHash: VALID_PROOF_HASH,
        name: "Mac Studio",
        platform: "darwin",
        arch: "arm64",
      },
    })
    expect(created.status).toBe(201)
    expect(created.headers.get("Cache-Control")).toContain("no-store")
    const createdBody = (await created.json()) as Record<string, unknown>
    expect(createdBody).toEqual({
      status: "created",
      machineId: "cm_new",
      bootstrapToken: VALID_BOOTSTRAP,
      expiresAt: "2026-12-23T04:00:00.000Z",
    })
    expect(JSON.stringify(createdBody)).not.toContain("cmk_")

    m.createOrRecoverAutoPairClaim.mockResolvedValueOnce({
      status: "recovered",
      machineId: "cm_new",
      bootstrapToken: VALID_BOOTSTRAP,
      expiresAt: "2026-12-23T04:05:00.000Z",
    })
    const recovered = await req.human("POST", "/api/community/machines/auto-pair", {
      body: {
        operationId: "op_1234567890123456",
        deviceFingerprint: VALID_FP,
        recoveryProofHash: VALID_PROOF_HASH,
        recoveryProof: VALID_PROOF,
      },
    })
    expect(recovered.status).toBe(200)
    await expect(recovered.json()).resolves.toMatchObject({ status: "recovered", machineId: "cm_new" })

    m.createOrRecoverAutoPairClaim.mockResolvedValueOnce({
      status: "conflict",
      code: "device_already_paired",
      machineId: "cm_existing",
    })
    const directConflict = await directReq.human("POST", "/auto-pair", {
      body: {
        operationId: "op_1234567890123456",
        deviceFingerprint: VALID_FP,
        recoveryProofHash: VALID_PROOF_HASH,
      },
    })
    expect(directConflict.status).toBe(409)
    expect(directConflict.headers.get("Cache-Control")).toBe("no-store")
    await expect(directConflict.json()).resolves.toMatchObject({
      error: "device_already_paired",
      code: "device_already_paired",
      machineId: "cm_existing",
    })

    m.createOrRecoverAutoPairClaim.mockResolvedValueOnce({
      status: "conflict",
      code: "device_already_paired",
      machineId: "cm_existing",
    })
    const conflict = await req.human("POST", "/api/community/machines/auto-pair", {
      body: {
        operationId: "op_1234567890123456",
        deviceFingerprint: VALID_FP,
        recoveryProofHash: VALID_PROOF_HASH,
      },
    })
    expect(conflict.status).toBe(409)
    await expect(conflict.json()).resolves.toMatchObject({
      contractVersion: BUSINESS_SCHEMA_VERSION,
      error: {
        code: "idempotency_conflict",
        message: "device_already_paired",
        details: ["cm_existing"],
      },
    })

    const LimitErr = queries.productPlan.MachineLimitReachedError
    m.createOrRecoverAutoPairClaim.mockRejectedValueOnce(
      new LimitErr({
        plan: { id: "free", name: "Free" },
        owned: 1,
        online: 1,
        max: 1,
      } as never),
    )
    const directLimitRes = await directReq.human("POST", "/auto-pair", {
      body: {
        operationId: "op_1234567890123456",
        deviceFingerprint: VALID_FP,
        recoveryProofHash: VALID_PROOF_HASH,
      },
    })
    expect(directLimitRes.status).toBe(409)
    await expect(directLimitRes.json()).resolves.toMatchObject({
      error: "MACHINE_LIMIT_REACHED",
      code: "MACHINE_LIMIT_REACHED",
    })

    m.createOrRecoverAutoPairClaim.mockRejectedValueOnce(
      new LimitErr({
        plan: { id: "free", name: "Free" },
        owned: 1,
        online: 1,
        max: 1,
      } as never),
    )
    const limitRes = await req.human("POST", "/api/community/machines/auto-pair", {
      body: {
        operationId: "op_1234567890123456",
        deviceFingerprint: VALID_FP,
        recoveryProofHash: VALID_PROOF_HASH,
      },
    })
    expect(limitRes.status).toBe(409)
    await expect(limitRes.json()).resolves.toMatchObject({
      contractVersion: BUSINESS_SCHEMA_VERSION,
      error: {
        code: "idempotency_conflict",
        message: "MACHINE_LIMIT_REACHED",
      },
    })

    const UnavailErr = queries.productPlan.ProductEntitlementUnavailableError
    m.createOrRecoverAutoPairClaim.mockRejectedValueOnce(
      new UnavailErr("machines.max", "plan_unavailable"),
    )
    const unavailRes = await req.human("POST", "/api/community/machines/auto-pair", {
      body: {
        operationId: "op_1234567890123456",
        deviceFingerprint: VALID_FP,
        recoveryProofHash: VALID_PROOF_HASH,
      },
    })
    expect(unavailRes.status).toBe(503)
  })

  it("handles POST /auto-pair/exchange without cookies, enforces IP + token-hash rate limits, and broadcasts MACHINE_CREATED", async () => {
    m.checkRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 15 })
    const ipLimited = await req.raw("POST", "/api/community/machines/auto-pair/exchange", {
      body: { machineId: "cm_new", bootstrapToken: VALID_BOOTSTRAP, deviceFingerprint: VALID_FP },
    })
    expect(ipLimited.status).toBe(429)
    expect(ipLimited.headers.get("Retry-After")).toBe("15")

    m.checkRateLimit
      .mockResolvedValueOnce({ allowed: true })
      .mockResolvedValueOnce({ allowed: false, retryAfterSec: 25 })
    const tokenLimited = await req.raw("POST", "/api/community/machines/auto-pair/exchange", {
      body: { machineId: "cm_new", bootstrapToken: VALID_BOOTSTRAP, deviceFingerprint: VALID_FP },
    })
    expect(tokenLimited.status).toBe(429)
    expect(tokenLimited.headers.get("Retry-After")).toBe("25")
    expect(m.checkRateLimit).toHaveBeenNthCalledWith(
      3,
      expect.anything(),
      "community:autoPairExchangeToken",
      "0123456789abcdef",
    )

    m.exchangeAutoPairBootstrapToken.mockResolvedValueOnce({
      ok: true,
      machineId: "cm_new",
      ownerUserId: "u_owner",
      machineKey: "cmk_minted_secret_12345678901234567890",
      credential: "cmk_minted_secret_12345678901234567890",
      expiresAt: null,
      sessionOutcome: "committed",
    })
    const { ctx, flush } = makeExecutionCtx()
    const okRes = await app.fetch(
      new Request("https://alook.ai/api/community/machines/auto-pair/exchange", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          machineId: "cm_new",
          bootstrapToken: VALID_BOOTSTRAP,
          deviceFingerprint: VALID_FP,
          hostname: "mac-studio",
          os: "darwin",
          version: "0.1.115",
        }),
      }),
      makeEnv(),
      ctx,
    )
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get("Cache-Control")).toContain("no-store")
    await expect(okRes.json()).resolves.toEqual({
      machineId: "cm_new",
      ownerUserId: "u_owner",
      machineKey: "cmk_minted_secret_12345678901234567890",
      credential: "cmk_minted_secret_12345678901234567890",
      expiresAt: null,
      sessionOutcome: "committed",
    })
    await flush()
    expect(m.broadcastToUser).toHaveBeenCalledWith(
      expect.anything(),
      "u_owner",
      expect.objectContaining({ type: WS_EVENTS.MACHINE_CREATED }),
    )

    m.exchangeAutoPairBootstrapToken.mockResolvedValueOnce({
      ok: false,
      status: 409,
      code: "bootstrap_already_consumed",
      error: "Bootstrap token has already been used",
    })
    const replayRes = await req.raw("POST", "/api/community/machines/auto-pair/exchange", {
      body: { machineId: "cm_new", bootstrapToken: VALID_BOOTSTRAP, deviceFingerprint: VALID_FP },
    })
    expect(replayRes.status).toBe(409)
    await expect(replayRes.json()).resolves.toMatchObject({ code: "bootstrap_already_consumed" })

    m.broadcastToUser.mockClear()
    m.exchangeAutoPairBootstrapToken.mockResolvedValueOnce({
      ok: false,
      status: 401,
      code: "invalid_bootstrap_token",
      error: "Invalid bootstrap token",
    })
    const deletedRes = await req.raw("POST", "/api/community/machines/auto-pair/exchange", {
      body: { machineId: "cm_new", bootstrapToken: VALID_BOOTSTRAP, deviceFingerprint: VALID_FP },
    })
    expect(deletedRes.status).toBe(401)
    await expect(deletedRes.json()).resolves.toMatchObject({ code: "invalid_bootstrap_token" })
    expect(m.broadcastToUser).not.toHaveBeenCalled()
  })
})
