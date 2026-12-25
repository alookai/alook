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
  it("records clean pathnames, clears on list roots, and ignores same-leaf or non-returnable routes", () => {
    let stack: readonly MobileReturnStackEntry[] = []
    stack = pushMobileReturnEntry(stack, { fromHref: "/c/channels/s1?from=inbox", toHref: "/c/channels/s1/t1?seq=42" })
    expect(stack).toEqual([{ leafKey: "/c/channels/s1/t1", returnHref: "/c/channels/s1" }])
    expect(readMobileReturnHref(stack, "/c/channels/s1/t1?seq=42")).toBe("/c/channels/s1")
    expect(readMobileReturnHref(stack, "/c/channels/s1/other")).toBeNull()
    expect(readMobileReturnHref(stack, "/c/me")).toBeNull()

    expect(pushMobileReturnEntry(stack, { fromHref: "/c/channels/s1/t1", toHref: "/c/channels/s1/t1?seq=9" })).toBe(stack)
    expect(pushMobileReturnEntry(stack, { fromHref: "/c/channels/s1/t1", toHref: "/settings" })).toBe(stack)
    expect(pushMobileReturnEntry(stack, { fromHref: "/c/channels/s1/t1", toHref: "/c/work" })).toBe(stack)
    expect(pushMobileReturnEntry([], { fromHref: "/c", toHref: "/c/channels/s1/t1" })).toEqual([])
    expect(pushMobileReturnEntry([], { fromHref: "/c/messages/m1", toHref: "/c/channels/s1/t1" })).toEqual([])
    expect(rewindMobileReturnStack(stack, "/c/channels/s1/t1?seq=9")).toBe(stack)

    expect(pushMobileReturnEntry(stack, { fromHref: "/c/channels/s1/t1", toHref: "/c/me" })).toEqual([])
    expect(pushMobileReturnEntry(stack, { fromHref: "/c/channels/s1/t1", toHref: "/c/channels/s1" })).toEqual([])
    expect(rewindMobileReturnStack(stack, "/c/channels/s1")).toEqual([])
  })

  it("unwinds multi-step stacks, handles cold pops, truncates superseded entries, and caps depth at 20", () => {
    let stack = pushMobileReturnEntry([], { fromHref: "/c/me", toHref: "/c/me/dm1" })
    stack = pushMobileReturnEntry(stack, { fromHref: "/c/me/dm1", toHref: "/c/me/th1" })
    expect(readMobileReturnHref(stack, "/c/me/th1")).toBe("/c/me/dm1")

    stack = rewindMobileReturnStack(stack, "/c/me/dm1")
    expect(stack).toEqual([{ leafKey: "/c/me/dm1", returnHref: "/c/me" }])
    expect(rewindMobileReturnStack(stack, "/c/me")).toEqual([])

    const cold = pushMobileReturnEntry([], { fromHref: "/c/channels/s1/c2", toHref: "/c/channels/s1/t1" })
    expect(rewindMobileReturnStack(cold, "/c/channels/s1/c2")).toEqual([])
    expect(rewindMobileReturnStack(cold, "/c/me/bots")).toEqual([])

    let superseded = pushMobileReturnEntry([], { fromHref: "/c/channels/s1", toHref: "/c/channels/s1/c1" })
    superseded = pushMobileReturnEntry(superseded, { fromHref: "/c/channels/s1/c1", toHref: "/c/channels/s1/t1" })
    superseded = pushMobileReturnEntry(superseded, { fromHref: "/c/channels/s1/c1", toHref: "/c/channels/s1/t2" })
    expect(superseded).toEqual([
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

  it("carries returnHref across /c/messages/:id and prevents same-thread self-loops", () => {
    const crossScope = pushMobileReturnEntry([], { fromHref: "/c/me", toHref: "/c/messages/msg_1" })
    const resolved = rewindMobileReturnStack(crossScope, "/c/channels/s1/t1?seq=5", { fromHref: "/c/messages/msg_1" })
    expect(resolved).toEqual([{ leafKey: "/c/channels/s1/t1", returnHref: "/c/me" }])

    // Inside thread T (entered from server root), jumping via /c/messages/:id back into T preserves server root without self-loop.
    const inThread = pushMobileReturnEntry([], { fromHref: "/c/channels/s1", toHref: "/c/channels/s1/t1" })
    const viaMsg = pushMobileReturnEntry(inThread, { fromHref: "/c/channels/s1/t1", toHref: "/c/messages/msg_2" })
    const sameThread = rewindMobileReturnStack(viaMsg, "/c/channels/s1/t1?seq=9", { fromHref: "/c/messages/msg_2" })
    expect(sameThread).toEqual([{ leafKey: "/c/channels/s1/t1", returnHref: "/c/channels/s1" }])

    // Cold-loaded thread jumping via /c/messages/:id back into itself pops cleanly to empty stack.
    const coldViaMsg = pushMobileReturnEntry([], { fromHref: "/c/channels/s1/t1", toHref: "/c/messages/msg_3" })
    expect(rewindMobileReturnStack(coldViaMsg, "/c/channels/s1/t1?seq=3", { fromHref: "/c/messages/msg_3" })).toEqual([])

    // Jumping via /c/messages/:id to an earlier leaf in the stack rewinds cleanly instead of creating a cycle.
    const nested = pushMobileReturnEntry(inThread, { fromHref: "/c/channels/s1/t1", toHref: "/c/channels/s1/c2" })
    const nestedMsg = pushMobileReturnEntry(nested, { fromHref: "/c/channels/s1/c2", toHref: "/c/messages/msg_4" })
    expect(rewindMobileReturnStack(nestedMsg, "/c/channels/s1/t1?seq=1", { fromHref: "/c/messages/msg_4" })).toEqual([
      { leafKey: "/c/channels/s1/t1", returnHref: "/c/channels/s1" },
    ])
  })

  it("resolves thread back targets (rejecting self-loops) and same-server background channel IDs", () => {
    expect(resolveMobileThreadBackTarget({
      returnHref: "/c/channels/s1", fallbackParentPath: "/c/channels/s1/c1", currentHref: "/c/channels/s1/t1",
    })).toBe("/c/channels/s1")
    expect(resolveMobileThreadBackTarget({
      returnHref: "/c/channels/s1/t1", fallbackParentPath: "/c/channels/s1/c1", currentHref: "/c/channels/s1/t1?seq=4",
    })).toBe("/c/channels/s1/c1")
    expect(resolveMobileThreadBackTarget({ returnHref: null, fallbackParentPath: "/c/me/dm1" })).toBe("/c/me/dm1")

    expect(resolveSameServerBackgroundChannelId("/c/channels/s1", "s1", "t1")).toBeNull()
    expect(resolveSameServerBackgroundChannelId("/c/channels/s1/c1", "s1", "t1")).toBe("c1")
    expect(resolveSameServerBackgroundChannelId("/c/channels/s1/c2", "s1", "t1")).toBe("c2")
    expect(resolveSameServerBackgroundChannelId("/c/channels/s1/t1", "s1", "t1")).toBeNull()
    expect(resolveSameServerBackgroundChannelId("/c/channels/s2/c2", "s1", "t1")).toBeNull()
    expect(resolveSameServerBackgroundChannelId("/c/me", "s1", "t1")).toBeNull()
  })
})
