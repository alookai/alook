import { describe, expect, it, vi } from "vitest"
import { warmWorkerdSubIsolates } from "./run-ui-perf-ci"

describe("warmWorkerdSubIsolates", () => {
  it("probes realtime and messaging health in parallel and cancels bodies without touching inbox", async () => {
    const urls: string[] = []
    const cancels: string[] = []
    const fetchStub = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      urls.push(url)
      const status = url.endsWith("/api/health/realtime") ? 200 : 503
      return {
        status,
        body: {
          cancel: async () => {
            cancels.push(url)
          },
        },
      } as unknown as Response
    })

    const result = await warmWorkerdSubIsolates("http://localhost:3000", fetchStub as unknown as typeof fetch, 500)

    expect(urls).toEqual([
      "http://localhost:3000/api/health/realtime",
      "http://localhost:3000/api/health/messaging",
    ])
    expect(cancels).toEqual(urls)
    expect(result.realtimeStatus).toBe(200)
    expect(result.messagingStatus).toBe(503)
    expect(result.elapsedMs).toBeGreaterThanOrEqual(0)
  })

  it("treats rejected probes as non-fatal null statuses", async () => {
    const fetchStub = vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith("/api/health/realtime")) {
        return { status: 200, body: null } as unknown as Response
      }
      throw new Error("messaging sub-isolate unavailable")
    })

    const result = await warmWorkerdSubIsolates("http://localhost:3000", fetchStub as unknown as typeof fetch, 250)
    expect(result.realtimeStatus).toBe(200)
    expect(result.messagingStatus).toBeNull()
  })
})
