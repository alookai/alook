import { describe, it, expect, vi, beforeEach } from "vitest"
import { createJsonRequest } from "@/test/api-route-harness"

const { mockGetMachineByIdForUser, mockListBotsForMachine, mockPushBatchResetToMachine } = vi.hoisted(() => ({
  mockGetMachineByIdForUser: vi.fn(),
  mockListBotsForMachine: vi.fn(),
  mockPushBatchResetToMachine: vi.fn(),
}))

vi.mock("@/lib/db", async () => (await import("@/test/api-route-harness")).mockRouteDb())
vi.mock("@/lib/middleware/auth", async () => (await import("@/test/api-route-harness")).mockHumanAuth({ userId: () => ctx?.actor ?? "owner_1" }))
vi.mock("@/lib/community/bots/bot-push", () => ({ pushBatchResetToMachine: mockPushBatchResetToMachine }))
vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityMachine: { getMachineByIdForUser: mockGetMachineByIdForUser },
  communityBot: { listBotsForMachine: mockListBotsForMachine },
}))

import { POST } from "./route"

const req = () => createJsonRequest("/api/community/machines/mac_1/reset-agents", "POST")
const ctx = { params: { id: "mac_1" } } as any

// Two bots bound to the machine — one with a configured model, one default —
// AND deliberately one that would be idle (scope ②: batch resets ALL bound,
// running or not; the route doesn't filter by running state).
const BOUND_BOTS = [
  { id: "b1", name: "zoe", discriminator: "0042", description: "", ownerName: "o", ownerDiscriminator: "0001", runtime: "claude", modelName: "claude-opus-4-6" },
  { id: "b2", name: "max", discriminator: "0043", description: "", ownerName: "o", ownerDiscriminator: "0001", runtime: "claude", modelName: null },
]

describe("POST /api/community/machines/[id]/reset-agents (batch reset)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("non-owner (machine not owned) → 404, never enumerates bots, never pushes", async () => {
    mockGetMachineByIdForUser.mockResolvedValue(null)

    const res = await POST(req(), ctx)
    expect(res.status).toBe(404)
    expect(mockListBotsForMachine).not.toHaveBeenCalled()
    expect(mockPushBatchResetToMachine).not.toHaveBeenCalled()
  })

  it("owner but no bots bound → 200 {dispatched:0}, never pushes", async () => {
    mockGetMachineByIdForUser.mockResolvedValue({ id: "mac_1", userId: "owner_1" })
    mockListBotsForMachine.mockResolvedValue([])

    const res = await POST(req(), ctx)
    expect(res.status).toBe(200)
    const body = await res.json() as { dispatched: number }
    expect(body.dispatched).toBe(0)
    expect(mockPushBatchResetToMachine).not.toHaveBeenCalled()
  })

  it("owner + bots bound + daemon offline (sent:0) → 409", async () => {
    mockGetMachineByIdForUser.mockResolvedValue({ id: "mac_1", userId: "owner_1" })
    mockListBotsForMachine.mockResolvedValue(BOUND_BOTS)
    mockPushBatchResetToMachine.mockResolvedValue({ sent: 0 })

    const res = await POST(req(), ctx)
    expect(res.status).toBe(409)
    expect(mockPushBatchResetToMachine).toHaveBeenCalledTimes(1)
  })

  it("owner + bots bound + daemon online → 200 {dispatched:N} with ONE batch frame carrying all agents", async () => {
    mockGetMachineByIdForUser.mockResolvedValue({ id: "mac_1", userId: "owner_1" })
    mockListBotsForMachine.mockResolvedValue(BOUND_BOTS)
    mockPushBatchResetToMachine.mockResolvedValue({ sent: 2 })

    const res = await POST(req(), ctx)
    expect(res.status).toBe(200)
    const body = await res.json() as { dispatched: number }
    expect(body.dispatched).toBe(2)

    // ONE push (batch), NOT N single pushes (Gus: dedicated command, not fan-out).
    expect(mockPushBatchResetToMachine).toHaveBeenCalledTimes(1)
    const [_env, machineId, resets] = mockPushBatchResetToMachine.mock.calls[0]!
    expect(machineId).toBe("mac_1")
    expect(resets).toHaveLength(2)
    expect(resets.map((r: any) => r.agentId).sort()).toEqual(["b1", "b2"])
    // Each entry carries its own launchId + config.
    for (const r of resets) {
      expect(typeof r.launchId).toBe("string")
      expect(r.launchId.length).toBeGreaterThan(0)
      expect(r.config).toBeDefined()
    }
  })

  it("regression: per-agent config carries the bot's configured model (not default), resolved independently", async () => {
    mockGetMachineByIdForUser.mockResolvedValue({ id: "mac_1", userId: "owner_1" })
    mockListBotsForMachine.mockResolvedValue(BOUND_BOTS)
    mockPushBatchResetToMachine.mockResolvedValue({ sent: 2 })

    await POST(req(), ctx)
    const [, , resets] = mockPushBatchResetToMachine.mock.calls[0]!
    const b1 = resets.find((r: any) => r.agentId === "b1")!
    const b2 = resets.find((r: any) => r.agentId === "b2")!
    // b1 has a named model, b2 falls back to default — resolved per-agent.
    expect(b1.config.model).toEqual({ kind: "named", name: "claude-opus-4-6" })
    expect(b2.config.model).toEqual({ kind: "default" })
  })
})
