import { describe, it, expect, vi, beforeEach } from "vitest"
import { createJsonRequest } from "@/test/api-route-harness"

const {
  mockGetBotOwnedBy,
  mockGetBotWakeContext,
  mockInsertBotAuditSessionReset,
  mockTouchBotRefreshContext,
  mockBroadcastToUser,
  mockPushAgentResetToMachine,
} = vi.hoisted(() => ({
  mockGetBotOwnedBy: vi.fn(),
  mockGetBotWakeContext: vi.fn(),
  mockInsertBotAuditSessionReset: vi.fn(),
  mockTouchBotRefreshContext: vi.fn(),
  mockBroadcastToUser: vi.fn(),
  mockPushAgentResetToMachine: vi.fn(),
}))

vi.mock("@/lib/db", async () => (await import("@/test/api-route-harness")).mockRouteDb())
vi.mock("@/lib/middleware/auth", async () => (await import("@/test/api-route-harness")).mockHumanAuth({ userId: () => ctx?.actor ?? "owner_1" }))
vi.mock("@/lib/broadcast", () => ({ broadcastToUser: mockBroadcastToUser }))
vi.mock("@/lib/community/bots/bot-push", () => ({ pushAgentResetToMachine: mockPushAgentResetToMachine }))
vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityBot: { getBotOwnedBy: mockGetBotOwnedBy, getBotWakeContext: mockGetBotWakeContext, touchBotRefreshContext: mockTouchBotRefreshContext },
  communityBotAuditLog: { insertBotAuditSessionReset: mockInsertBotAuditSessionReset },
}))

import { POST } from "./route"

const req = () => createJsonRequest("/api/community/bots/b1/reset-session", "POST")
const ctx = { params: { id: "b1" } } as any

const READY_CTX = {
  state: "ready" as const,
  botUserId: "b1",
  name: "zoe",
  discriminator: "0042",
  machineId: "mac_1",
  runtime: "claude",
  modelName: "claude-opus-4-6",
  ownerUserId: "owner_1",
}

function seedOwnedAndBound() {
  mockGetBotOwnedBy.mockResolvedValue({ id: "b1", ownerUserId: "owner_1", machineId: "mac_1", runtime: "claude" })
  mockGetBotWakeContext.mockResolvedValue(READY_CTX)
}

describe("POST /api/community/bots/[id]/reset-session", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("non-owner → 404 (getBotOwnedBy already filters by ownerUserId) and never pushes / never touches audit", async () => {
    mockGetBotOwnedBy.mockResolvedValue(null)

    const res = await POST(req(), ctx)
    expect(res.status).toBe(404)
    expect(mockPushAgentResetToMachine).not.toHaveBeenCalled()
    expect(mockInsertBotAuditSessionReset).not.toHaveBeenCalled()
    expect(mockBroadcastToUser).not.toHaveBeenCalled()
  })

  it("bot has no active binding → 409 and never pushes / never touches audit", async () => {
    mockGetBotOwnedBy.mockResolvedValue({ id: "b1", ownerUserId: "owner_1", machineId: null, runtime: null })

    const res = await POST(req(), ctx)
    expect(res.status).toBe(409)
    expect(mockPushAgentResetToMachine).not.toHaveBeenCalled()
    expect(mockInsertBotAuditSessionReset).not.toHaveBeenCalled()
  })

  it("bot wake context not ready (bot_unbound) → 409 and never pushes / never touches audit", async () => {
    mockGetBotOwnedBy.mockResolvedValue({ id: "b1", ownerUserId: "owner_1", machineId: "mac_1", runtime: "claude" })
    mockGetBotWakeContext.mockResolvedValue({ state: "bot_unbound" })

    const res = await POST(req(), ctx)
    expect(res.status).toBe(409)
    expect(mockPushAgentResetToMachine).not.toHaveBeenCalled()
    expect(mockInsertBotAuditSessionReset).not.toHaveBeenCalled()
  })

  it("owner + bound + daemon offline (sent:0) → 409 and never touches audit / never broadcasts", async () => {
    seedOwnedAndBound()
    mockPushAgentResetToMachine.mockResolvedValue({ sent: 0 })

    const res = await POST(req(), ctx)
    expect(res.status).toBe(409)
    expect(mockPushAgentResetToMachine).toHaveBeenCalledTimes(1)
    expect(mockInsertBotAuditSessionReset).not.toHaveBeenCalled()
    // No audit row means no refresh happened → the timestamp is not stamped
    // either (they share the one chokepoint).
    expect(mockTouchBotRefreshContext).not.toHaveBeenCalled()
    expect(mockBroadcastToUser).not.toHaveBeenCalled()
  })

  it("owner + bound + daemon online (sent:1) → 200 dispatch-only; audit/awake/broadcast re-homed to daemon completion, NOT written here", async () => {
    seedOwnedAndBound()
    mockPushAgentResetToMachine.mockResolvedValue({ sent: 1 })

    const res = await POST(req(), ctx)
    expect(res.status).toBe(200)
    const body = await res.json() as { ok: boolean }
    expect(body.ok).toBe(true)

    expect(mockPushAgentResetToMachine).toHaveBeenCalledTimes(1)
    const [_env, machineId, args] = mockPushAgentResetToMachine.mock.calls[0]!
    expect(machineId).toBe("mac_1")
    expect(args).toMatchObject({ agentId: "b1" })
    expect(typeof args.launchId).toBe("string")
    expect(args.launchId.length).toBeGreaterThan(0)
    expect(args.config).toBeDefined()

    // The `session_reset` audit row + lastRefreshContextAt stamp + broadcast are
    // re-homed to the daemon completion signal (agent_session frame at
    // reborn-ready), so the record reflects "the reset actually completed," not
    // "the command was dispatched." The route must NOT write any of them.
    expect(mockInsertBotAuditSessionReset).not.toHaveBeenCalled()
    expect(mockTouchBotRefreshContext).not.toHaveBeenCalled()
    expect(mockBroadcastToUser).not.toHaveBeenCalled()
  })

  it("regression: reset sends the bot's configured model in config.model (not default)", async () => {
    seedOwnedAndBound()
    mockPushAgentResetToMachine.mockResolvedValue({ sent: 1 })

    const res = await POST(req(), ctx)
    expect(res.status).toBe(200)
    const [, , args] = mockPushAgentResetToMachine.mock.calls[0]!
    expect(args.config.model).toEqual({ kind: "named", name: "claude-opus-4-6" })
  })
})
