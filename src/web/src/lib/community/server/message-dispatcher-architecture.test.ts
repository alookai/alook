import contractText0 from "./fanout.server.ts?raw"
import contractText1 from "./message-dispatcher.server.ts?raw"
import contractText2 from "./message-handler.server.ts?raw"
import contractText3 from "./queue-producer.server.ts?raw"
import contractText4 from "./message-send.server.ts?raw"
import { existsSync } from "node:fs"
import { describe, expect, it } from "vitest"

const contractSources: Record<string, string> = {
  "./fanout.server.ts": contractText0,
  "./message-dispatcher.server.ts": contractText1,
  "./message-handler.server.ts": contractText2,
  "./queue-producer.server.ts": contractText3,
  "./message-send.server.ts": contractText4,
}
const source = (path: string) => {
  if (!(path in contractSources)) throw new Error("unregistered contract source: " + path)
  return contractSources[path]
}

describe("committed-message delivery architecture", () => {
  it("keeps the message handler as a persistence-to-dispatch seam", () => {
    const handler = source("./message-handler.server.ts")
    expect(handler).toContain("dispatchCommittedMessage(db, created.id")
    expect(handler).not.toMatch(
      /dispatchMessageNotify|resolveChannelRecipients|wakeMessageRow|enqueueBotWakes/,
    )
    expect(handler).not.toMatch(/type:\s*WS_EVENTS\.MESSAGE_CREATE/)
  })

  it("removes message wake policy from generic fanout", () => {
    const fanout = source("./fanout.server.ts")
    expect(fanout).not.toMatch(/queue-producer|wakeMessageRow|excludeWakeUserId|maybeEnqueueWakes/)
  })

  it("leaves queue-producer as task transport rather than a second planner", () => {
    const producer = source("./queue-producer.server.ts")
    expect(producer).toContain("enqueueQueueTasks")
    expect(producer).not.toMatch(/\bqueries\b|findWakeCandidates|resolveNotificationEligibility/)
  })

  it("keeps the committed-message dispatcher decoupled from the JEV adapter", () => {
    const dispatcher = source("./message-dispatcher.server.ts")
    expect(dispatcher).not.toMatch(
      /jev-wake-gate|JevWakeGateInput|selectJevWakeCandidates|wakeGateInput|loadWakeConversation/,
    )
  })

  it("deletes the old per-recipient notify and JEV implementations", () => {
    expect(existsSync(new URL("../notify.ts", import.meta.url))).toBe(false)
    expect(existsSync(new URL("../notify.test.ts", import.meta.url))).toBe(false)
    expect(existsSync(new URL("../jev-send-dedup.ts", import.meta.url))).toBe(false)
    expect(existsSync(new URL("../jev-decision-provider.ts", import.meta.url))).toBe(false)
    expect(existsSync(new URL("./notify.server.ts", import.meta.url))).toBe(false)
    expect(existsSync(new URL("./jev-send-dedup.server.ts", import.meta.url))).toBe(false)
    expect(existsSync(new URL("./jev-decision-provider.server.ts", import.meta.url))).toBe(false)
    expect(source("./message-send.server.ts")).not.toMatch(/jev-send-dedup|isDuplicateBotMessage|DUPLICATE_MESSAGE_ERROR/)
  })
})
