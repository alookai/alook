import { describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  getActiveDoNamesForMachine: vi.fn(),
  getEarliestNextRunMs: vi.fn(async () => null),
  listDueEventsForOwner: vi.fn(async () => []),
}))

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    ctx: unknown
    env: unknown
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx
      this.env = env
    }
  },
}))

vi.mock("@alook/shared/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@alook/shared/db")>()
  return {
    ...actual,
    createDb: () => ({}),
    withD1Retry: <T>(op: () => Promise<T>) => op(),
    queries: {
      ...actual.queries,
      communityMachine: {
        ...actual.queries.communityMachine,
        getActiveDoNamesForMachine: (...args: unknown[]) => mocks.getActiveDoNamesForMachine(...args),
      },
      communitySchedule: {
        ...actual.queries.communitySchedule,
        getEarliestNextRunMs: (...args: unknown[]) => mocks.getEarliestNextRunMs(...args),
        listDueEventsForOwner: (...args: unknown[]) => mocks.listDueEventsForOwner(...args),
      },
    },
  }
})

import { OwnerScheduleDurableObject } from "./owner-schedule-do"

describe("OwnerScheduleDurableObject doNamesCache eviction", () => {
  it("evicts a rejected machine DO-name lookup so the next push retries and succeeds", async () => {
    const stubFetch = vi.fn(async () => new Response(JSON.stringify({ sent: 1 }), { status: 200 }))
    const env = {
      DB: {} as D1Database,
      WS_DO: {
        idFromName: vi.fn((name: string) => name),
        get: vi.fn(() => ({ fetch: stubFetch })),
      },
    } as unknown as Env
    const ctx = {
      storage: {
        get: vi.fn(async () => null),
        put: vi.fn(async () => undefined),
        setAlarm: vi.fn(async () => undefined),
        deleteAlarm: vi.fn(async () => undefined),
        deleteAll: vi.fn(async () => undefined),
      },
    } as unknown as DurableObjectState

    mocks.getActiveDoNamesForMachine
      .mockRejectedValueOnce(new Error("transient D1 failure"))
      .mockResolvedValueOnce(["do-machine-1"])

    const obj = new OwnerScheduleDurableObject(ctx, env) as unknown as {
      pushAgentEventToMachine(
        machineId: string,
        command: { type: "agent:event" },
        doNamesCache: Map<string, Promise<string[]>>,
      ): Promise<{ sent: number }>
    }

    const cache = new Map<string, Promise<string[]>>()
    const cmd = { type: "agent:event" as const }
    await expect(obj.pushAgentEventToMachine("mach-1", cmd, cache)).rejects.toThrow("transient D1 failure")
    await Promise.resolve()
    expect(cache.has("mach-1")).toBe(false)

    await expect(obj.pushAgentEventToMachine("mach-1", cmd, cache)).resolves.toEqual({ sent: 1 })
    expect(mocks.getActiveDoNamesForMachine).toHaveBeenCalledTimes(2)
    expect(stubFetch).toHaveBeenCalledTimes(1)
  })

  it("rejects sync-alarm and resync-bots with 403 when body.ownerUserId mismatches X-Alook-Schedule-Owner", async () => {
    const env = {
      DB: {} as D1Database,
      WS_DO: {
        idFromName: vi.fn((name: string) => name),
        get: vi.fn(() => ({ fetch: vi.fn() })),
      },
    } as unknown as Env
    const ctx = {
      storage: {
        get: vi.fn(async () => null),
        put: vi.fn(async () => undefined),
        setAlarm: vi.fn(async () => undefined),
        deleteAlarm: vi.fn(async () => undefined),
        deleteAll: vi.fn(async () => undefined),
      },
    } as unknown as DurableObjectState

    const obj = new OwnerScheduleDurableObject(ctx, env)
    const syncMismatch = await obj.fetch(new Request("http://internal/sync-alarm", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Alook-Schedule-Owner": "owner-a",
      },
      body: JSON.stringify({ ownerUserId: "owner-b" }),
    }))
    expect(syncMismatch.status).toBe(403)

    const resyncMismatch = await obj.fetch(new Request("http://internal/resync-bots", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Alook-Schedule-Owner": "owner-a",
      },
      body: JSON.stringify({ ownerUserId: "owner-b", botIds: ["bot-1"] }),
    }))
    expect(resyncMismatch.status).toBe(403)
    expect(mocks.getEarliestNextRunMs).not.toHaveBeenCalled()

    // Empty header falls back to persisted ownerUserId in storage instead of bypassing mismatch check
    ;(ctx.storage.get as ReturnType<typeof vi.fn>).mockResolvedValueOnce("owner-stored")
    const emptyHeaderMismatch = await obj.fetch(new Request("http://internal/sync-alarm", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Alook-Schedule-Owner": "   ",
      },
      body: JSON.stringify({ ownerUserId: "owner-other" }),
    }))
    expect(emptyHeaderMismatch.status).toBe(403)
    expect(mocks.getEarliestNextRunMs).not.toHaveBeenCalled()
  })
})
