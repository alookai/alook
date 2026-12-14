import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  clearLastWorkThreadId,
  getLastWorkThreadId,
  lastWorkThreadKey,
  resolveWorkThreadsLandingHref,
  setLastWorkThreadId,
} from "./last-work-thread"

describe("last-work-thread", () => {
  let storage: Record<string, string>

  beforeEach(() => {
    storage = {}
    vi.unstubAllGlobals()
    vi.stubGlobal("window", new EventTarget())
    vi.stubGlobal("localStorage", {
      getItem: vi.fn((key: string) => storage[key] ?? null),
      setItem: vi.fn((key: string, value: string) => { storage[key] = value }),
      removeItem: vi.fn((key: string) => { delete storage[key] }),
    })
  })

  it("stores, reads, and clears the remembered work thread under the account-scoped work-threads prefix", () => {
    expect(lastWorkThreadKey()).toBe("alook:work-threads:lastThread")
    expect(getLastWorkThreadId()).toBeNull()

    setLastWorkThreadId("wt_thread_b")
    expect(getLastWorkThreadId()).toBe("wt_thread_b")

    clearLastWorkThreadId("wt_other")
    expect(getLastWorkThreadId()).toBe("wt_thread_b")

    clearLastWorkThreadId("wt_thread_b")
    expect(getLastWorkThreadId()).toBeNull()
  })

  it("rejects unsafe thread IDs and clears dirty storage values on read", () => {
    for (const dirty of ["", ".", "..", "a/b", "a?b", "a#b", "a b"]) {
      setLastWorkThreadId("wt_valid")
      setLastWorkThreadId(dirty)
      expect(getLastWorkThreadId()).toBeNull()
    }

    storage[lastWorkThreadKey()] = "bad/id"
    expect(getLastWorkThreadId()).toBeNull()
    expect(storage[lastWorkThreadKey()]).toBeUndefined()
  })

  it("restores remembered thread only on desktop and always lands on /c/me/threads on mobile or unknown", () => {
    expect(resolveWorkThreadsLandingHref({ lastThreadId: "wt_thread_b", breakpoint: "desktop" })).toBe("/c/me/threads/wt_thread_b")
    expect(resolveWorkThreadsLandingHref({ lastThreadId: null, breakpoint: "desktop" })).toBe("/c/me/threads")
    expect(resolveWorkThreadsLandingHref({ lastThreadId: "bad/id", breakpoint: "desktop" })).toBe("/c/me/threads")
    expect(resolveWorkThreadsLandingHref({ lastThreadId: "wt_thread_b", breakpoint: "mobile" })).toBe("/c/me/threads")
    expect(resolveWorkThreadsLandingHref({ lastThreadId: "wt_thread_b", breakpoint: "unknown" })).toBe("/c/me/threads")
  })
})
