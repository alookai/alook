import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  createOrGetDM: vi.fn(),
  getBotWakeContext: vi.fn(),
  push: vi.fn(),
}))

vi.mock("@alook/shared/db", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  return {
    ...actual,
    queries: {
      ...actual.queries,
      communityFriendship: { ensureNewSiblingBotFriendships: mocks.connect },
      communityDm: { createOrGetDM: mocks.createOrGetDM },
      communityBot: { ...actual.queries.communityBot, getBotWakeContext: mocks.getBotWakeContext },
    },
  }
})
vi.mock("../bots/bot-push", () => ({ pushBotEventToMachine: mocks.push }))

import { completeBotCreation, botCreationFailure } from "./bot-creation.server"

const bots = ["a", "b"].map((id) => ({
  id,
  name: id === "a" ? "Alpha" : "Beta",
  discriminator: "0001",
  description: "Code reviewer",
  machineId: "machine",
}))

function readyWakeContext(botId: string) {
  return {
    state: "ready" as const,
    machineId: "machine",
    runtime: "claude",
    modelName: null,
    reasoningEffort: null,
    runtimeConfigRevision: 0,
    name: botId === "a" ? "Alpha" : "Beta",
    discriminator: "0001",
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.connect.mockResolvedValue({ blocked: false })
  mocks.createOrGetDM.mockImplementation(async (_db: unknown, { userId2 }: { userId2: string }) => ({ id: `dm-${userId2}` }))
  mocks.getBotWakeContext.mockImplementation(async (_db: unknown, botId: string) => readyWakeContext(botId))
  mocks.push.mockResolvedValue({ sent: 1 })
})

describe("completeBotCreation", () => {
  it("creates owner DMs, pushes bot:added before agent:event greeting wake, and survives sibling friendship failure", async () => {
    mocks.connect.mockRejectedValueOnce(new Error("temporary friendship failure"))

    const result = await completeBotCreation(
      {} as Env,
      {} as never,
      "owner",
      { name: "Owner", discriminator: "0002" },
      bots,
    )

    expect(mocks.connect).toHaveBeenCalledExactlyOnceWith({}, "owner", ["a", "b"])
    expect(mocks.createOrGetDM).toHaveBeenCalledTimes(2)
    expect(mocks.createOrGetDM).toHaveBeenNthCalledWith(1, {}, { userId1: "owner", userId2: "a" })
    expect(mocks.createOrGetDM).toHaveBeenNthCalledWith(2, {}, { userId1: "owner", userId2: "b" })
    expect(result.dmIds).toEqual(new Map([["a", "dm-a"], ["b", "dm-b"]]))

    expect(
      mocks.push.mock.calls.map(([, machineId, event]) => [
        machineId,
        event.type,
        event.type === "bot:added" ? event.botId : event.agentId,
      ]),
    ).toEqual([
      ["machine", "bot:added", "a"],
      ["machine", "bot:added", "b"],
      ["machine", "agent:event", "a"],
      ["machine", "agent:event", "b"],
    ])

    const greetingEvent = mocks.push.mock.calls[2]?.[2] as { type: string; prompt: string }
    expect(greetingEvent.type).toBe("agent:event")
    expect(greetingEvent.prompt).toContain("@Owner#0002")
    expect(greetingEvent.prompt).toContain("$ALOOK_CLI message send --target \"/.dm/Owner#0002\" --stdin")
    expect(greetingEvent.prompt).not.toContain("--remind-after")
  })

  it("still creates owner DMs and pushes bot:added without agent:event when greet is false", async () => {
    const result = await completeBotCreation(
      {} as Env,
      {} as never,
      "owner",
      { name: "Owner", discriminator: "0002" },
      [bots[0]!],
      { greet: false },
    )

    expect(result.dmIds).toEqual(new Map([["a", "dm-a"]]))
    expect(mocks.createOrGetDM).toHaveBeenCalledExactlyOnceWith({}, { userId1: "owner", userId2: "a" })
    expect(mocks.getBotWakeContext).not.toHaveBeenCalled()
    expect(mocks.push.mock.calls.map(([, , event]) => event.type)).toEqual(["bot:added"])
  })

  it("never rejects when machine is offline (sent === 0) or push throws", async () => {
    mocks.push
      .mockResolvedValueOnce({ sent: 0 })
      .mockRejectedValueOnce(new Error("machine socket closed"))

    const result = await completeBotCreation(
      {} as Env,
      {} as never,
      "owner",
      { name: "Owner", discriminator: "0002" },
      [bots[0]!],
    )

    expect(result.dmIds).toEqual(new Map([["a", "dm-a"]]))
    expect(mocks.push).toHaveBeenCalledTimes(2)
  })

  it("skips agent:event when wake context is not ready", async () => {
    mocks.getBotWakeContext.mockResolvedValueOnce({ state: "inactive" })

    const result = await completeBotCreation(
      {} as Env,
      {} as never,
      "owner",
      { name: "Owner", discriminator: "0002" },
      [bots[0]!],
    )

    expect(result.dmIds).toEqual(new Map([["a", "dm-a"]]))
    expect(mocks.push.mock.calls.map(([, , event]) => event.type)).toEqual(["bot:added"])
  })
})

it("preserves unexpected errors for the route error handler", () => {
  const error = new Error("unexpected creation failure")
  expect(() => botCreationFailure(error, { requestId: "request" })).toThrow(error)
})
