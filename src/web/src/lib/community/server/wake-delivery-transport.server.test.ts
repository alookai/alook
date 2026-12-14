import { beforeEach, describe, expect, it, vi } from "vitest"
import type { HostCommand } from "@alook/shared"

const mockWsDoFetch = vi.fn()
const mockRunWakeTriggerAuditsBatchSafe = vi.fn()

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => ({ env: { WS_DO_WORKER: {} } }),
}))

vi.mock("@/lib/broadcast", () => ({
  wsDoFetch: (...args: unknown[]) => mockWsDoFetch(...args),
}))

vi.mock("@alook/shared/wake-dispatch", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/wake-dispatch")>("@alook/shared/wake-dispatch")
  return {
    ...actual,
    runWakeTriggerAuditsBatchSafe: (...args: unknown[]) => mockRunWakeTriggerAuditsBatchSafe(...args),
  }
})

import { recordDirectWakeAudits, sendDirectMachineWakes } from "./wake-delivery-transport.server"

const wakeCmd = (agentId: string) => ({
  type: "agent:wake",
  agentId,
  config: { version: 1, runtime: "codex" },
  launchId: `wake_${agentId}`,
  unreadNotice: { kind: "unread_notice", channel: "/Alook#5620/general", latestSeq: 7, channelId: "c1" },
}) as unknown as HostCommand

describe("wake-delivery-transport", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("routes single-bot wake through wsDoFetch to /forward-agent-wake", async () => {
    mockWsDoFetch.mockResolvedValueOnce(new Response(JSON.stringify({ attempted: 1, sent: 1 }), { status: 200 }))

    const result = await sendDirectMachineWakes("m1", [wakeCmd("bot_1")])

    expect(result).toEqual({ attempted: true })
    expect(mockWsDoFetch).toHaveBeenCalledTimes(1)
    expect(mockWsDoFetch.mock.calls[0]![1]).toBe("/community-machine/by-id/m1/forward-agent-wake")
  })

  it("routes multi-bot wake through wsDoFetch to /forward-agent-wake-batch", async () => {
    mockWsDoFetch.mockResolvedValueOnce(new Response(JSON.stringify({ attempted: 1, sent: 1 }), { status: 200 }))

    const result = await sendDirectMachineWakes("m1", [wakeCmd("bot_1"), wakeCmd("bot_2")])

    expect(result).toEqual({ attempted: true })
    expect(mockWsDoFetch).toHaveBeenCalledTimes(1)
    expect(mockWsDoFetch.mock.calls[0]![1]).toBe("/community-machine/by-id/m1/forward-agent-wake-batch")
    expect(JSON.parse(mockWsDoFetch.mock.calls[0]![2].body)).toEqual({
      commands: [wakeCmd("bot_1"), wakeCmd("bot_2")],
    })
  })

  it("runs direct wake audits in a single batch call with wsDoFetch-backed env and shares one sender lookup cache across bots", async () => {
    mockRunWakeTriggerAuditsBatchSafe.mockResolvedValue(undefined)
    const sharedCache = new Map<string, Promise<string | null>>()
    const audits = [
      {
        botUserId: "bot_1",
        ownerUserId: "owner_1",
        launchId: "wake_1",
        messageId: "msg_1",
        channel: "/Alook#5620/general",
        seq: 7,
        authorId: "author_1",
        isMention: true,
      },
      {
        botUserId: "bot_2",
        ownerUserId: "owner_2",
        launchId: "wake_2",
        messageId: "msg_1",
        channel: "/Alook#5620/general",
        seq: 7,
        authorId: "author_1",
        isMention: false,
      },
    ]
    await recordDirectWakeAudits({} as never, audits, sharedCache)
    expect(mockRunWakeTriggerAuditsBatchSafe).toHaveBeenCalledTimes(1)
    expect(mockRunWakeTriggerAuditsBatchSafe.mock.calls[0]![2]).toEqual(audits)
    expect(mockRunWakeTriggerAuditsBatchSafe.mock.calls[0]![3]).toEqual({ senderHandleByAuthorId: sharedCache })
  })
})
