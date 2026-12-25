import { describe, expect, it } from "vitest"
import {
  MAX_MOBILE_RETURN_STACK_DEPTH,
  pushMobileReturnEntry,
  readMobileReturnHref,
  resolveMobileThreadBackTarget,
  resolveSameServerBackgroundChannelId,
  rewindMobileReturnStack,
  type MobileReturnStackEntry,
} from "./mobile-return-stack"

describe("mobile return stack helpers", () => {
  it("records clean pathnames without stale query params when pushing across leaves", () => {
    let stack: readonly MobileReturnStackEntry[] = []
    stack = pushMobileReturnEntry(stack, {
      fromHref: "/c/channels/s1?from=inbox",
      toHref: "/c/channels/s1/t1?seq=42",
    })
    expect(stack).toEqual([{ leafKey: "/c/channels/s1/t1", returnHref: "/c/channels/s1" }])
    expect(readMobileReturnHref(stack, "/c/channels/s1/t1?seq=42")).toBe("/c/channels/s1")
    expect(readMobileReturnHref(stack, "/c/channels/s1/t1")).toBe("/c/channels/s1")
    expect(readMobileReturnHref(stack, "/c/channels/s1/other")).toBeNull()
  })

  it("clears the stack when navigating to a list root or rewinding to one", () => {
    let stack = pushMobileReturnEntry([], {
      fromHref: "/c/me",
      toHref: "/c/me/dm1",
    })
    stack = pushMobileReturnEntry(stack, {
      fromHref: "/c/me/dm1",
      toHref: "/c/me/th1",
    })
    expect(pushMobileReturnEntry(stack, { fromHref: "/c/me/th1", toHref: "/c/me" })).toEqual([])
    expect(pushMobileReturnEntry(stack, { fromHref: "/c/me/th1", toHref: "/c/channels/s1" })).toEqual([])
    expect(rewindMobileReturnStack(stack, "/c/me")).toEqual([])
    expect(rewindMobileReturnStack(stack, "/c/channels/s1")).toEqual([])
    expect(readMobileReturnHref(stack, "/c/me")).toBeNull()
  })

  it("ignores same-leaf navigations, external routes, and non-returnable redirects", () => {
    const initial = pushMobileReturnEntry([], {
      fromHref: "/c/channels/s1",
      toHref: "/c/channels/s1/t1",
    })
    expect(pushMobileReturnEntry(initial, { fromHref: "/c/channels/s1/t1", toHref: "/c/channels/s1/t1?seq=9" })).toBe(initial)
    expect(pushMobileReturnEntry(initial, { fromHref: "/c/channels/s1/t1", toHref: "/settings" })).toBe(initial)
    expect(pushMobileReturnEntry(initial, { fromHref: "/c/channels/s1/t1", toHref: "/c/work" })).toBe(initial)
    expect(pushMobileReturnEntry([], { fromHref: "/c", toHref: "/c/channels/s1/t1" })).toEqual([])
    expect(pushMobileReturnEntry([], { fromHref: "/c/messages/m1", toHref: "/c/channels/s1/t1" })).toEqual([])
    expect(rewindMobileReturnStack(initial, "/c/channels/s1/t1?seq=9")).toBe(initial)
  })

  it("unwinds multi-step stacks cleanly and handles cold-entry parent pops", () => {
    let stack = pushMobileReturnEntry([], { fromHref: "/c/me", toHref: "/c/me/dm1" })
    stack = pushMobileReturnEntry(stack, { fromHref: "/c/me/dm1", toHref: "/c/me/th1" })
    expect(readMobileReturnHref(stack, "/c/me/th1")).toBe("/c/me/dm1")

    stack = rewindMobileReturnStack(stack, "/c/me/dm1")
    expect(stack).toEqual([{ leafKey: "/c/me/dm1", returnHref: "/c/me" }])
    expect(readMobileReturnHref(stack, "/c/me/dm1")).toBe("/c/me")

    stack = rewindMobileReturnStack(stack, "/c/me")
    expect(stack).toEqual([])

    const coldChain = pushMobileReturnEntry([], { fromHref: "/c/channels/s1/c2", toHref: "/c/channels/s1/t1" })
    expect(rewindMobileReturnStack(coldChain, "/c/channels/s1/c2")).toEqual([])
    expect(rewindMobileReturnStack(coldChain, "/c/me/bots")).toEqual([])
  })

  it("carries returnHref across /c/messages/:id resolution redirects", () => {
    const pending = pushMobileReturnEntry([], {
      fromHref: "/c/me",
      toHref: "/c/messages/msg_1",
    })
    expect(pending).toEqual([{ leafKey: "/c/messages/msg_1", returnHref: "/c/me" }])

    const resolved = rewindMobileReturnStack(pending, "/c/channels/s1/t1?seq=5", {
      fromHref: "/c/messages/msg_1",
    })
    expect(resolved).toEqual([{ leafKey: "/c/channels/s1/t1", returnHref: "/c/me" }])
    expect(readMobileReturnHref(resolved, "/c/channels/s1/t1")).toBe("/c/me")
  })

  it("truncates superseded forward entries and caps stack depth at 20", () => {
    let stack = pushMobileReturnEntry([], { fromHref: "/c/channels/s1", toHref: "/c/channels/s1/c1" })
    stack = pushMobileReturnEntry(stack, { fromHref: "/c/channels/s1/c1", toHref: "/c/channels/s1/t1" })
    // Rapid forward push from c1 supersedes uncommitted t1 without duplicating c1.
    stack = pushMobileReturnEntry(stack, { fromHref: "/c/channels/s1/c1", toHref: "/c/channels/s1/t2" })
    expect(stack).toEqual([
      { leafKey: "/c/channels/s1/c1", returnHref: "/c/channels/s1" },
      { leafKey: "/c/channels/s1/t2", returnHref: "/c/channels/s1/c1" },
    ])

    let deep: readonly MobileReturnStackEntry[] = []
    let prev = "/c/channels/s1"
    for (let i = 1; i <= MAX_MOBILE_RETURN_STACK_DEPTH + 5; i += 1) {
      const next = `/c/channels/s1/c${i}`
      deep = pushMobileReturnEntry(deep, { fromHref: prev, toHref: next })
      prev = next
    }
    expect(deep).toHaveLength(MAX_MOBILE_RETURN_STACK_DEPTH)
    expect(deep.at(-1)).toEqual({
      leafKey: `/c/channels/s1/c${MAX_MOBILE_RETURN_STACK_DEPTH + 5}`,
      returnHref: `/c/channels/s1/c${MAX_MOBILE_RETURN_STACK_DEPTH + 4}`,
    })
  })

  it("resolves thread back targets and same-server background channel IDs", () => {
    expect(resolveMobileThreadBackTarget({
      returnHref: "/c/channels/s1",
      fallbackParentPath: "/c/channels/s1/c1",
    })).toBe("/c/channels/s1")
    expect(resolveMobileThreadBackTarget({
      returnHref: null,
      fallbackParentPath: "/c/channels/s1/c1",
    })).toBe("/c/channels/s1/c1")
    expect(resolveMobileThreadBackTarget({
      returnHref: undefined,
      fallbackParentPath: "/c/me/dm1",
    })).toBe("/c/me/dm1")

    expect(resolveSameServerBackgroundChannelId("/c/channels/s1", "s1", "t1")).toBeNull()
    expect(resolveSameServerBackgroundChannelId("/c/channels/s1/c1", "s1", "t1")).toBe("c1")
    expect(resolveSameServerBackgroundChannelId("/c/channels/s1/c2", "s1", "t1")).toBe("c2")
    expect(resolveSameServerBackgroundChannelId("/c/channels/s1/t1", "s1", "t1")).toBeNull()
    expect(resolveSameServerBackgroundChannelId("/c/channels/s2/c2", "s1", "t1")).toBeNull()
    expect(resolveSameServerBackgroundChannelId("/c/me", "s1", "t1")).toBeNull()
  })
})
