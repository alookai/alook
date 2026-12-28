import { describe, expect, it } from "vitest"
import {
  acquireSurfaceState,
  peekOrCreateSurfaceState,
  releaseSurfaceState,
} from "./state"

describe("genui surface state LRU store", () => {
  it("retains pinned surfaces and evicts oldest unpinned entries beyond 128", () => {
    const pinned = acquireSurfaceState("lru-pinned-key")
    pinned.set("v", 99)

    for (let i = 0; i < 140; i += 1) {
      const s = peekOrCreateSurfaceState(`lru-ephemeral-${i}`)
      s.set("i", i)
    }

    expect(peekOrCreateSurfaceState("lru-pinned-key").get("v")).toBe(99)
    expect(peekOrCreateSurfaceState("lru-ephemeral-0").get("i")).toBeUndefined()
    expect(peekOrCreateSurfaceState("lru-ephemeral-139").get("i")).toBe(139)

    releaseSurfaceState("lru-pinned-key")
  })
})
