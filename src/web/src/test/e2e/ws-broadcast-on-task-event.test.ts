import { describe, it, expect, beforeAll } from "vitest"
import { randomUUID } from "crypto"
import { DEV_WS_DO_URL } from "@alook/shared"

let wsAvailable = false

async function checkWsAvailable(): Promise<boolean> {
  try {
    const res = await fetch(DEV_WS_DO_URL, { method: "GET" })
    return res.status < 500
  } catch {
    return false
  }
}

beforeAll(async () => {
  wsAvailable = await checkWsAvailable()
})

describe("WS user broadcast and retired daemon endpoint", () => {
  it("broadcast to non-existent user returns 200 with sent=0", async () => {
    if (!wsAvailable) return

    const fakeUserId = `u_nonexistent_${randomUUID().slice(0, 8)}`
    const res = await fetch(`${DEV_WS_DO_URL}/broadcast/user/${fakeUserId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "test.ping" }),
    })
    expect(res.status).toBe(200)
    const data = await res.json() as { sent: number }
    expect(data.sent).toBe(0)
  })

  it("retired daemon broadcast cannot deliver legacy tasks", async () => {
    if (!wsAvailable) return

    const res = await fetch(`${DEV_WS_DO_URL}/broadcast/daemon/retired-test-daemon`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "daemon.tasks", tasks: [] }),
    })
    expect(res.status).toBe(405)
  })
})
