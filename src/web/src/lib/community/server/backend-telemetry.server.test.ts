import { expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({ machines: vi.fn(), bots: vi.fn(), quotas: vi.fn(async () => new Map()) }))
vi.mock("@alook/shared/db", async (original) => {
  const actual = await original<typeof import("@alook/shared/db")>()
  return { ...actual, queries: { ...actual.queries,
    communityMachine: { ...actual.queries.communityMachine, listMachinesForUser: mocks.machines, listMachineBackendQuotasForUser: mocks.quotas },
    communityBot: { ...actual.queries.communityBot, listBotsForOwner: mocks.bots, getBotDailyTokenUsageForOwner: vi.fn(async () => new Map()) },
    productPlan: { ...actual.queries.productPlan, resolveMachinesMaxForUser: vi.fn(async () => ({ plan: "free", value: 10 })), getBotCapacitySummary: vi.fn(async () => ({ plan: "free", limit: 10, ownedCount: 4, activeCount: 4 })) },
  } }
})
import { readCommunityMachines } from "./machines.server"
import { readCommunityBotUsage } from "./bots.server"

const backends = ["qoder", "copilot", "cursor-sdk", "pi-durable"]
it("reports supported quota readers without inventing observations and keeps unsupported and unknown distinct", async () => {
  const capabilities = [
    ["cursor", "supported"], ["cursor-sdk", "supported"], ["copilot", "supported"],
    ["qoder", "supported"], ["agy", "supported"], ["antigravity", "unsupported"], ["pi-durable", "unsupported"], ["unknown", "unknown"],
  ]
  mocks.quotas.mockResolvedValueOnce(new Map([
    ["machine", [{
      quota: {
        agentBackendId: "antigravity" as never,
        observation: { status: "available", sourceEpoch: "A".repeat(22), freshForSeconds: 300, planName: "Ultra", limits: [] },
      },
      observedAt: new Date().toISOString(),
    }]],
  ]))
  mocks.machines.mockResolvedValue([{ id: "machine", status: "online", availableRuntimes: capabilities.map(([id]) => ({ id })) }])
  const result = await readCommunityMachines({} as never, "owner")
  expect(result.machines[0].quota).toEqual(capabilities.map(([agentBackendId, capability]) => ({
    scope: { kind: "machine_backend", machineId: "machine", agentBackendId },
    capability, runtimeState: "healthy", snapshot: { status: "pending" },
  })))
  expect(mocks.machines).toHaveBeenCalledWith(expect.anything(), "owner")
})
it("reports supported usage for all four new backends without inventing measured tokens", async () => {
  const rows = [...backends, "unknown"].map((runtime, index) => ({ id: `bot-${index}`, runtime, name: runtime, discriminator: "1234", description: "", image: null, avatarVersion: 0, presence: "offline", ownerUserId: "owner" }))
  mocks.bots.mockResolvedValue(rows)
  const result = await readCommunityBotUsage({} as never, "owner")
  expect(rows.map(({ id }) => result.usageByBotId[id]?.capability)).toEqual([...backends.map(() => "supported"), "unknown"])
  expect(result.usageByBotId["bot-0"]?.days.at(-1)?.metrics).toEqual({ input: null, output: null, cache: null })
})
