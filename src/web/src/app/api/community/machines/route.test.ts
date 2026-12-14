import { machineResourceFixture } from "@/test/community-resource-fixtures"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const mockListMachinesForUser = vi.fn()
const mockListMachineBackendQuotasForUser = vi.fn()

vi.mock("@/lib/db", () => ({ getDb: vi.fn(() => ({})), getPrimaryDb: vi.fn(() => ({})) }))

vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  productPlan: { resolveMachinesMaxForUser: vi.fn(async () => ({ plan: { id: "free", displayName: "Free" }, isFounder: false, value: 1 })) },
  communityMachine: { listMachinesForUser: (...args: unknown[]) => mockListMachinesForUser(...args), listMachineBackendQuotasForUser: (...args: unknown[]) => mockListMachineBackendQuotasForUser(...args) },
}))

vi.mock("@/lib/middleware/auth", () => ({
  resolveHumanAuth: async () => ({ context: { env: { DB: {} }, userId: "u1", email: "u@t.com" } }),
}))

import { GET } from "./route"
import { queries } from "@alook/shared/db"

describe("GET /api/community/machines — provider quota", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("returns the list without requesting entitlement or quota observations", async () => {
    const machines = [machineResourceFixture({ id: "machine", status: "online", availableRuntimes: [] })]
    mockListMachinesForUser.mockResolvedValue(machines)
    mockListMachineBackendQuotasForUser.mockImplementation(() => new Promise(() => {}))
    const response = await GET(new NextRequest("http://localhost/api/community/machines?view=list"))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ machines, complete: true })
    expect(queries.productPlan.resolveMachinesMaxForUser).not.toHaveBeenCalled()
    expect(mockListMachineBackendQuotasForUser).not.toHaveBeenCalled()
    expect(mockListMachinesForUser).toHaveBeenCalledWith(expect.anything(), "u1")
  })

  it("keeps optional observations separate from the machine entity list", async () => {
    mockListMachinesForUser.mockResolvedValue([machineResourceFixture({ id: "machine", status: "online", availableRuntimes: [] })])
    mockListMachineBackendQuotasForUser.mockResolvedValue(new Map())
    const response = await GET(new NextRequest("http://localhost/api/community/machines?view=observations"))
    const body = await response.json()
    expect(body).not.toHaveProperty("machines")
    expect(body).toMatchObject({ machineCapacity: { ownedCount: 1, onlineCount: 1 }, quotas: [{ machineId: "machine", quota: [] }] })
  })

  it.each(["available", "error", "pending"] as const)("reports supported Cursor quota with a %s snapshot", async (status) => {
    const observedAt = new Date().toISOString()
    const limits = [{
      bucket: {
        limitId: "cursor-weekly",
        product: { kind: "reported", id: "cursor", displayName: "Cursor" },
        model: { kind: "unknown" },
        window: { kind: "provider_defined", id: "weekly", displayName: "Weekly limit" },
      },
      usedPercent: 12.5,
    }]
    mockListMachinesForUser.mockResolvedValue([{
      id: "cm_1", status: "online", availableRuntimes: [{ id: "cursor", status: "healthy" }],
    }])
    const observation = status === "available"
      ? { status, sourceEpoch: "A".repeat(22), freshForSeconds: 300, limits }
      : { status: "error", sourceEpoch: "A".repeat(22), code: "unavailable", retryable: true }
    mockListMachineBackendQuotasForUser.mockResolvedValue(new Map([[
      "cm_1", status === "pending" ? [] : [{ observedAt, quota: { agentBackendId: "cursor", observation } }],
    ]]))

    const response = await GET(new NextRequest("http://localhost/api/community/machines"))
    const body = await response.json()
    expect(response.status).toBe(200)
    expect(body.machines[0].quota).toEqual([{
      scope: { kind: "machine_backend", machineId: "cm_1", agentBackendId: "cursor" },
      capability: "supported", runtimeState: "healthy",
      snapshot: status === "available"
        ? { status, observedAt, limits }
        : status === "error" ? { status, code: "unavailable" } : { status },
    }])
    expect(JSON.stringify(body)).not.toContain("sourceEpoch")
    expect(JSON.stringify(body)).not.toContain("retryable")
  })

  it("includes 30-day bounded dailyHistory alongside live quota when stored", async () => {
    const today = new Date().toISOString().slice(0, 10)
    const observedAt = `${today}T12:00:00.000Z`
    const limits = [{
      bucket: {
        limitId: "weekly",
        product: { kind: "reported" as const, id: "claude", displayName: "Claude" },
        model: { kind: "not_applicable" as const },
        window: { kind: "rolling" as const, durationSeconds: 604_800, displayName: "Weekly" },
      },
      usedPercent: 30,
    }]
    mockListMachinesForUser.mockResolvedValue([{ id: "cm_1", status: "online", availableRuntimes: [{ id: "claude", status: "healthy" }] }])
    mockListMachineBackendQuotasForUser.mockResolvedValue(new Map([[
      "cm_1", [{
        observedAt,
        timeZone: null,
        quota: {
          agentBackendId: "claude",
          observation: { status: "available", sourceEpoch: "A".repeat(22), planName: "Max", freshForSeconds: 300, limits },
        },
        dailyHistory: [
          { day: "2020-01-01", planName: "Max", observedAt: "2020-01-01T12:00:00.000Z", limits },
          { day: today, planName: "Max", observedAt, limits },
        ],
      }],
    ]]))

    const response = await GET(new NextRequest("http://localhost/api/community/machines?view=observations"))
    expect(response.status).toBe(200)
    const body = await response.json() as {
      quotas: Array<{ machineId: string; quota: Array<{ dailyHistory?: Array<{ day: string }> }> }>
    }
    expect(body.quotas[0]?.quota[0]?.dailyHistory?.map((item) => item.day)).toEqual([today])
  })

  it("reports agy quota as supported while keeping legacy antigravity and codex unsupported and ignoring legacy stored rows", async () => {
    mockListMachinesForUser.mockResolvedValue([{ id: "machine", status: "online", availableRuntimes: [{ id: "agy", status: "healthy" }, { id: "antigravity", status: "healthy" }, { id: "codex", status: "healthy" }] }])
    mockListMachineBackendQuotasForUser.mockResolvedValue(new Map([[
      "machine", [
        {
          observedAt: new Date().toISOString(),
          quota: {
            agentBackendId: "agy",
            observation: { status: "error", sourceEpoch: "A".repeat(22), code: "unauthorized", retryable: false },
          },
        },
        {
          observedAt: new Date().toISOString(),
          quota: {
            agentBackendId: "antigravity",
            observation: { status: "error", sourceEpoch: "B".repeat(22), code: "unauthorized", retryable: false },
          },
        },
        {
          observedAt: new Date().toISOString(),
          quota: {
            agentBackendId: "codex",
            observation: { status: "error", sourceEpoch: "C".repeat(22), code: "unauthorized", retryable: false },
          },
        },
      ],
    ]]))
    const response = await GET(new NextRequest("http://localhost/api/community/machines"))
    const body = await response.json()
    expect(body.machines[0].quota).toEqual([
      {
        scope: { kind: "machine_backend", machineId: "machine", agentBackendId: "agy" },
        capability: "supported", runtimeState: "healthy", snapshot: { status: "error", code: "unauthorized" },
      },
      {
        scope: { kind: "machine_backend", machineId: "machine", agentBackendId: "antigravity" },
        capability: "unsupported", runtimeState: "healthy", snapshot: { status: "pending" },
      },
      {
        scope: { kind: "machine_backend", machineId: "machine", agentBackendId: "codex" },
        capability: "unsupported", runtimeState: "healthy", snapshot: { status: "pending" },
      },
    ])
  })

  it("keeps same-runtime catalogs isolated between machine rows", async () => {
    const runtime = (modelId: string) => ({
      id: "codex",
      status: "healthy",
      reasoning: {
        updateMode: "unsupported",
        models: [{ id: modelId, supportedReasoningEfforts: [] }],
      },
    })
    mockListMachinesForUser.mockResolvedValue([
      { id: "machine-a", status: "online", availableRuntimes: [runtime("a-model")] },
      { id: "machine-b", status: "online", availableRuntimes: [runtime("b-model")] },
    ])
    mockListMachineBackendQuotasForUser.mockResolvedValue(new Map())

    const response = await GET(new NextRequest("http://localhost/api/community/machines"))
    const body = await response.json() as { machines: Array<{ id: string; availableRuntimes: any[] }> }
    expect(body.machines.map((machine) => ({
      id: machine.id,
      models: machine.availableRuntimes[0]?.reasoning?.models.map((model: any) => model.id),
    }))).toEqual([
      { id: "machine-a", models: ["a-model"] },
      { id: "machine-b", models: ["b-model"] },
    ])
  })

  it("projects one safe machine/backend quota entry per reported runtime", async () => {
    const observedAt = new Date().toISOString()
    mockListMachinesForUser.mockResolvedValue([{
      id: "cm_1",
      status: "online",
      availableRuntimes: [
        { id: "codex-cli", status: "healthy" },
        { id: "claude", status: "unhealthy" },
        { id: "grok", status: "healthy" },
        { id: "cursor", status: "healthy" },
      ],
    }])
    mockListMachineBackendQuotasForUser.mockResolvedValue(new Map([[
      "cm_1",
      [
        {
          observedAt,
          quota: {
            agentBackendId: "codex-cli",
            observation: {
              status: "available",
              sourceEpoch: "S".repeat(22),
              planName: "Plus",
              freshForSeconds: 300,
              limits: [{
                bucket: {
                  limitId: "primary",
                  product: { kind: "reported", id: "codex", displayName: "Codex" },
                  model: { kind: "not_applicable" },
                  window: { kind: "rolling", durationSeconds: 18_000, displayName: "5 hour usage limit" },
                },
                usedPercent: 37.5,
              }],
            },
          },
        },
        {
          observedAt,
          quota: {
            agentBackendId: "grok",
            observation: {
              status: "available",
              sourceEpoch: "G".repeat(22),
              planName: "SuperGrok",
              freshForSeconds: 300,
              limits: [{
                bucket: {
                  limitId: "grok-build",
                  product: { kind: "reported", id: "grok", displayName: "Grok Build" },
                  model: { kind: "not_applicable" },
                  window: { kind: "provider_defined", id: "weekly", displayName: "Weekly limit" },
                },
                usedPercent: 12.5,
              }],
            },
          },
        },
        {
          observedAt,
          quota: {
            agentBackendId: "claude",
            observation: {
              status: "error",
              sourceEpoch: "T".repeat(22),
              code: "unauthorized",
              retryable: false,
            },
          },
        },
      ],
    ]]))

    const response = await GET(new NextRequest("http://localhost/api/community/machines"))
    const body = await response.json() as { machines: Array<{ quota: any[] }> }
    expect(response.status).toBe(200)
    expect(body.machines[0]!.quota).toEqual([
      {
        scope: { kind: "machine_backend", machineId: "cm_1", agentBackendId: "codex-cli" },
        capability: "supported",
        runtimeState: "healthy",
        snapshot: {
          status: "available",
          observedAt,
          planName: "Plus",
          limits: [expect.objectContaining({ usedPercent: 37.5 })],
        },
      },
      {
        scope: { kind: "machine_backend", machineId: "cm_1", agentBackendId: "claude" },
        capability: "supported",
        runtimeState: "unhealthy",
        snapshot: { status: "error", code: "unauthorized" },
      },
      {
        scope: { kind: "machine_backend", machineId: "cm_1", agentBackendId: "grok" },
        capability: "supported",
        runtimeState: "healthy",
        snapshot: {
          status: "available",
          observedAt,
          planName: "SuperGrok",
          limits: [expect.objectContaining({ usedPercent: 12.5 })],
        },
      },
      {
        scope: { kind: "machine_backend", machineId: "cm_1", agentBackendId: "cursor" },
        capability: "supported",
        runtimeState: "healthy",
        snapshot: { status: "pending" },
      },
    ])
    expect(JSON.stringify(body)).not.toContain("sourceEpoch")
    expect(JSON.stringify(body)).not.toContain("retryable")
    expect(mockListMachineBackendQuotasForUser).toHaveBeenCalledWith(expect.anything(), "u1")
  })

  it("distinguishes explicitly unsupported runtimes from unknown runtime capabilities", async () => {
    mockListMachinesForUser.mockResolvedValue([{
      id: "cm_1", status: "online",
      availableRuntimes: ["opencode", "pi", "custom-acp"].map((id) => ({ id, status: "healthy" })),
    }])
    mockListMachineBackendQuotasForUser.mockResolvedValue(new Map())
    const response = await GET(new NextRequest("http://localhost/api/community/machines"))
    expect(response.status).toBe(200)
    expect((await response.json()).machines[0].quota).toEqual([
      ["opencode", "unsupported"], ["pi", "unsupported"], ["custom-acp", "unknown"],
    ].map(([agentBackendId, capability]) => ({
      scope: { kind: "machine_backend", machineId: "cm_1", agentBackendId },
      capability, runtimeState: "healthy", snapshot: { status: "pending" },
    })))
  })

  it("marks an expired available observation stale and machine runtimes offline", async () => {
    mockListMachinesForUser.mockResolvedValue([{
      id: "cm_1",
      status: "offline",
      availableRuntimes: [{ id: "codex-cli", status: "healthy" }],
    }])
    mockListMachineBackendQuotasForUser.mockResolvedValue(new Map([[
      "cm_1",
      [{
        observedAt: "2020-01-01T00:00:00.000Z",
        quota: {
          agentBackendId: "codex-cli",
          observation: {
            status: "available",
            sourceEpoch: "U".repeat(22),
            freshForSeconds: 60,
            limits: [{
              bucket: {
                limitId: "primary",
                product: { kind: "unknown", displayName: "Codex" },
                model: { kind: "unknown" },
                window: { kind: "provider_defined", id: "primary", displayName: "Primary" },
              },
              usedPercent: 50,
            }],
          },
        },
      }],
    ]]))

    const response = await GET(new NextRequest("http://localhost/api/community/machines"))
    const body = await response.json() as { machines: Array<{ quota: any[] }> }
    expect(body.machines[0]!.quota[0]).toMatchObject({
      runtimeState: "offline",
      snapshot: { status: "stale", observedAt: "2020-01-01T00:00:00.000Z" },
    })
  })
  it("uses the listed rows for owned and online counts", async () => {
    mockListMachinesForUser.mockResolvedValue([{ id: "a", status: "online", availableRuntimes: [] }, { id: "b", status: "offline", availableRuntimes: [] }])
    mockListMachineBackendQuotasForUser.mockResolvedValue(new Map())
    const response = await GET(new NextRequest("http://localhost/api/community/machines"))
    expect((await response.json()).machineCapacity).toEqual({ plan: { id: "free", displayName: "Free" }, isFounder: false, limit: 1, ownedCount: 2, onlineCount: 1 })
  })
  it("returns 503 when machine entitlement is missing", async () => {
    vi.mocked(queries.productPlan.resolveMachinesMaxForUser).mockRejectedValueOnce(new queries.productPlan.ProductEntitlementUnavailableError("machines.max", "entitlement_missing"))
    const response = await GET(new NextRequest("http://localhost/api/community/machines"))
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: "MACHINE_LIMIT_UNAVAILABLE" })
    mockListMachinesForUser.mockRejectedValueOnce(new Error("db unavailable"))
    await expect(GET(new NextRequest("http://localhost/api/community/machines"))).rejects.toThrow("db unavailable")
  })

})
