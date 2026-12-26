import { QueryObserver } from "@tanstack/react-query"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createQueryClient, PERSIST_MAX_AGE_MS } from "./query-client"

afterEach(() => {
  vi.restoreAllMocks()
})

describe("createQueryClient", () => {
  it("defaults queries.gcTime to Infinity while keeping PERSIST_MAX_AGE_MS at 24 hours", () => {
    expect(PERSIST_MAX_AGE_MS).toBe(24 * 60 * 60 * 1000)

    const client = createQueryClient()
    expect(client.getDefaultOptions().queries?.gcTime).toBe(Infinity)
    expect(client.getDefaultOptions().queries?.staleTime).toBe(5_000)
    expect(client.getDefaultOptions().queries?.refetchOnWindowFocus).toBe(false)
    expect(client.getDefaultOptions().queries?.retry).toBe(1)
  })

  it("does not schedule or clear setTimeout GC timers when observers unmount from default queries", () => {
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout")
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout")

    const client = createQueryClient()
    client.setQueryData(["community", "channel", "alpha"], { ok: true })

    const observer = new QueryObserver(client, {
      queryKey: ["community", "channel", "alpha"],
      queryFn: () => Promise.resolve({ ok: true }),
      enabled: false,
    })
    const unsubscribe = observer.subscribe(() => {})
    unsubscribe()

    expect(setTimeoutSpy).not.toHaveBeenCalled()
    expect(clearTimeoutSpy).not.toHaveBeenCalled()
  })
})
