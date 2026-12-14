import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const mockGetMachineByIdForUser = vi.fn()
const mockPushMachineRuntimeUpdate = vi.fn()

vi.mock("@/lib/db", () => ({ getDb: vi.fn(() => ({})) }))
vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityMachine: { getMachineByIdForUser: (...args: unknown[]) => mockGetMachineByIdForUser(...args) },
}))
vi.mock("@/lib/community/bots/bot-push", () => ({
  pushMachineRuntimeUpdate: (...args: unknown[]) => mockPushMachineRuntimeUpdate(...args),
}))
vi.mock("@/lib/middleware/auth", () => ({
  humanAuthPolicy: {
    resolve: async () => ({
      context: {
        env: { DB: {} },
        userId: "owner_1",
        email: "owner@example.com",
        user: { isBot: false },
      },
    }),
  },
}))

import { POST } from "./route"

describe("POST /api/community/machines/[id]/runtimes/[runtimeId]/update", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("rejects cmk_ and crk_ bearers with 403 fail-closed", async () => {
    for (const bearer of ["Bearer cmk_machine", "bearer cmk_machine", "BEARER crk_runner", "Bearer\tcrk_runner"]) {
      const res = await POST(
        new NextRequest("http://localhost/api/community/machines/cm_1/runtimes/claude/update", {
          method: "POST",
          headers: { Authorization: bearer },
        }),
        { params: { id: "cm_1", runtimeId: "claude" } } as any,
      )
      expect(res.status).toBe(403)
    }
    expect(mockPushMachineRuntimeUpdate).not.toHaveBeenCalled()
  })

  it("validates runtimeId, ownership, online status, capability, and forwards to WS-DO", async () => {
    expect(
      (await POST(
        new NextRequest("http://localhost/api/community/machines/cm_1/runtimes/bad/update", { method: "POST" }),
        { params: { id: "cm_1", runtimeId: "bad" } } as any,
      )).status,
    ).toBe(400)

    mockGetMachineByIdForUser.mockResolvedValueOnce(null)
    expect(
      (await POST(
        new NextRequest("http://localhost/api/community/machines/cm_1/runtimes/claude/update", { method: "POST" }),
        { params: { id: "cm_1", runtimeId: "claude" } } as any,
      )).status,
    ).toBe(404)

    mockGetMachineByIdForUser.mockResolvedValueOnce({
      id: "cm_1",
      status: "online",
      availableRuntimes: [{ id: "claude", status: "healthy", installMethod: "npm", updateCapability: "supported" }],
    })
    mockPushMachineRuntimeUpdate.mockResolvedValueOnce({ sent: 1, unsupported: 0, deliveryError: false })

    const ok = await POST(
      new NextRequest("http://localhost/api/community/machines/cm_1/runtimes/claude/update", { method: "POST" }),
      { params: { id: "cm_1", runtimeId: "claude" } } as any,
    )
    expect(ok.status).toBe(202)
    const body = (await ok.json()) as { dispatched: boolean; requestId: string; machineId: string; runtimeId: string }
    expect(body).toMatchObject({ dispatched: true, machineId: "cm_1", runtimeId: "claude" })
    expect(mockPushMachineRuntimeUpdate).toHaveBeenCalledWith(expect.anything(), "cm_1", {
      requestId: body.requestId,
      runtimeId: "claude",
    })
  })
})
