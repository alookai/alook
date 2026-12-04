import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

const mocks = vi.hoisted(() => ({
  decide: vi.fn(),
  get: vi.fn(),
  connect: vi.fn(),
  createOrGetDM: vi.fn(),
  getBotWakeContext: vi.fn(),
  push: vi.fn(),
  broadcast: vi.fn(),
}))

vi.mock("@/lib/db", () => ({ getPrimaryDb: () => ({}) }))
vi.mock("@/lib/middleware/community-actor", async () => {
  const actual = await vi.importActual<typeof import("@/lib/middleware/community-actor")>("@/lib/middleware/community-actor")
  return {
    ...actual,
    communityActorPolicy: () => ({
      resolve: async () => ({
        context: {
          env: { DB: {} },
          actor: { kind: "human", userId: "owner", isBot: false },
        },
      }),
    }),
  }
})
vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return {
    ...actual,
    queries: {
      ...actual.queries,
      user: { ...actual.queries.user, getUserPublic: async () => ({ name: "Owner", discriminator: "0001" }) },
      communityBotCreation: {
        ...actual.queries.communityBotCreation,
        decideCreationRequest: (...args: unknown[]) => mocks.decide(...args),
        getCreationRequest: (...args: unknown[]) => mocks.get(...args),
      },
      communityFriendship: { ensureNewSiblingBotFriendships: (...args: unknown[]) => mocks.connect(...args) },
      communityDm: { createOrGetDM: (...args: unknown[]) => mocks.createOrGetDM(...args) },
      communityBot: { ...actual.queries.communityBot, getBotWakeContext: (...args: unknown[]) => mocks.getBotWakeContext(...args) },
    },
  }
})
vi.mock("@/lib/community/bot-push", () => ({ pushBotEventToMachine: (...args: unknown[]) => mocks.push(...args) }))
vi.mock("@/lib/community/fanout", () => ({ broadcastToUserSafe: (...args: unknown[]) => mocks.broadcast(...args) }))

import { PATCH } from "./route"

describe("PATCH /api/community/bots/creation-requests/[id] post-approval DM & greeting", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.connect.mockResolvedValue({ blocked: false })
    mocks.createOrGetDM.mockImplementation(async (_db: unknown, { userId2 }: { userId2: string }) => ({ id: `dm-${userId2}` }))
    mocks.getBotWakeContext.mockImplementation(async (_db: unknown, botId: string) => ({
      state: "ready",
      machineId: "machine-1",
      runtime: "claude",
      modelName: null,
      reasoningEffort: null,
      runtimeConfigRevision: 0,
      name: botId === "bot-1" ? "Reviewer" : "Tester",
      discriminator: "0002",
    }))
    mocks.push.mockResolvedValue({ sent: 1 })
  })

  it("creates owner DMs and wakes every approved bot to greet the owner after bot:added", async () => {
    const approved = {
      id: "req-1",
      requesterId: "requester",
      ownerId: "owner",
      channelId: "dm-req",
      messageId: "card-1",
      status: "approved" as const,
      createdAt: "2026-10-22T00:00:00.000Z",
      resolvedAt: "2026-10-22T00:01:00.000Z",
      decisionNonce: null,
      bots: [
        {
          itemId: "item-1",
          name: "Reviewer",
          description: "Reviews PRs",
          reason: "Independent review",
          machineId: "machine-1",
          machineName: "Work Mac",
          backendId: "claude",
          model: null,
          reasoningEffort: null,
          createdBot: { id: "bot-1", name: "Reviewer", discriminator: "0002", image: null, avatarVersion: 0 },
        },
        {
          itemId: "item-2",
          name: "Tester",
          description: "Runs QA checks",
          reason: "QA coverage",
          machineId: "machine-1",
          machineName: "Work Mac",
          backendId: "claude",
          model: null,
          reasoningEffort: null,
          createdBot: { id: "bot-2", name: "Tester", discriminator: "0003", image: null, avatarVersion: 0 },
        },
      ],
    }
    mocks.decide.mockResolvedValue({ row: approved, changed: true })

    const req = new NextRequest("http://localhost/api/community/bots/creation-requests/req-1", {
      method: "PATCH",
      body: JSON.stringify({ decision: "approve" }),
    })
    const res = await PATCH(req, { params: { id: "req-1" } })

    expect(res.status).toBe(200)
    expect(mocks.createOrGetDM).toHaveBeenCalledTimes(2)
    expect(mocks.createOrGetDM).toHaveBeenNthCalledWith(1, {}, { userId1: "owner", userId2: "bot-1" })
    expect(mocks.createOrGetDM).toHaveBeenNthCalledWith(2, {}, { userId1: "owner", userId2: "bot-2" })
    expect(
      mocks.push.mock.calls.map(([, , event]) => [
        event.type,
        event.type === "bot:added" ? event.botId : event.agentId,
      ]),
    ).toEqual([
      ["bot:added", "bot-1"],
      ["bot:added", "bot-2"],
      ["agent:event", "bot-1"],
      ["agent:event", "bot-2"],
    ])
  })
})
