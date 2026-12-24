import { describe, expect, it, vi } from "vitest"
import type { HostCommand } from "@alook/shared"
import { pushBotEventsBatchToMachine } from "./bot-push"

function makeEventCommand(id: string): Extract<HostCommand, { type: "agent:event" }> {
  return {
    type: "agent:event",
    agentId: "bot_1",
    config: {
      runtime: "codex",
      model: null,
      runtimeConfigRevision: 1,
      agentName: "Bot",
      agentHandle: "@Bot#0001",
    } as never,
    launchId: id,
    prompt: `prompt ${id}`,
  }
}

const twoCommands = () => [makeEventCommand("ev_1"), makeEventCommand("ev_2")]
const makeEnv = (fetchMock: ReturnType<typeof vi.fn>) => ({ WS_DO_WORKER: { fetch: fetchMock } }) as never

describe("pushBotEventsBatchToMachine", () => {
  it("routes single-command batches directly to /push without calling /push-batch", async () => {
    const fetchMock = vi.fn(async () => Response.json({ sent: 1 }))
    const res = await pushBotEventsBatchToMachine(makeEnv(fetchMock), "mach_1", [makeEventCommand("ev_1")])
    expect(res).toEqual({ sent: 1 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url] = fetchMock.mock.calls[0] as unknown as [string]
    expect(url).toContain("/community-machine/by-id/mach_1/push")
    expect(url).not.toContain("/push-batch")
  })

  it("sends 1 /push-batch request for multi-command batches", async () => {
    const fetchMock = vi.fn(async () => Response.json({ sent: 1 }))
    const res = await pushBotEventsBatchToMachine(makeEnv(fetchMock), "mach_1", twoCommands())
    expect(res).toEqual({ sent: 1 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toContain("/community-machine/by-id/mach_1/push-batch")
    expect(JSON.parse(String(init.body)).commands).toHaveLength(2)
  })

  it.each([404, 405])(
    "signals { sent: 0, unsupported: true } on HTTP %i during rolling upgrades without internal retry loop",
    async (status) => {
      const fetchMock = vi.fn(async () => new Response("unsupported", { status }))
      const res = await pushBotEventsBatchToMachine(makeEnv(fetchMock), "mach_1", twoCommands())
      expect(res).toEqual({ sent: 0, unsupported: true })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toContain("/push-batch")
    },
  )

  it.each([400, 500])("returns { sent: 0 } (not unsupported) on HTTP %i errors", async (status) => {
    const fetchMock = vi.fn(async () => new Response("err", { status }))
    const res = await pushBotEventsBatchToMachine(makeEnv(fetchMock), "mach_1", twoCommands())
    expect(res).toEqual({ sent: 0 })
    expect(res.unsupported).toBeUndefined()
  })

  it.each([{ sent: "bad" }, { sent: -1 }, { sent: 1.5 }, {}])(
    "returns { sent: 0 } on malformed receipt %j",
    async (receipt) => {
      const fetchMock = vi.fn(async () => Response.json(receipt))
      expect(await pushBotEventsBatchToMachine(makeEnv(fetchMock), "mach_1", twoCommands())).toEqual({
        sent: 0,
      })
    },
  )

  it("returns { sent: 0 } when fetch throws", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("ws-do unreachable")
    })
    expect(await pushBotEventsBatchToMachine(makeEnv(fetchMock), "mach_1", twoCommands())).toEqual({
      sent: 0,
    })
  })
})
