import { createElement } from "react"
import { act, render as rtlRender } from "@/test/react-dom-harness"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { CommunityApplicationNavigation } from "@/contexts/community/application-navigation"
import { useCommunityNavigationController } from "./use-community-navigation-controller"
import { normalizeCommunityHref, type CommunityCommittedFrame } from "@/lib/community/navigation/community-route"

const mocks = vi.hoisted(() => ({
  pathname: { current: "/c/me" },
  search: { current: new URLSearchParams() },
  push: vi.fn(),
  replace: vi.fn(),
  prefetch: vi.fn(),
  flushSync: vi.fn((fn: () => void) => fn()),
  queryClient: {},
  frame: {
    current: null as CommunityCommittedFrame | null,
  },
}))

vi.mock("react-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-dom")>()
  return {
    ...actual,
    flushSync: <R,>(fn: () => R): R => {
      mocks.flushSync(fn as () => void)
      return actual.flushSync(fn)
    },
  }
})

vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tanstack/react-query")>(),
  useQueryClient: () => mocks.queryClient,
}))

const mockRouter = {
  push: mocks.push,
  replace: mocks.replace,
  prefetch: mocks.prefetch,
}

vi.mock("next/navigation", () => ({
  usePathname: () => mocks.pathname.current,
  useSearchParams: () => mocks.search.current,
  useRouter: () => mockRouter,
}))
type Result = ReturnType<typeof useCommunityNavigationController>

function Capture({ onResult }: { onResult: (result: Result) => void }) {
  onResult(useCommunityNavigationController(mocks.frame.current!))
  return null
}

async function renderController() {
  let current!: Result
  let renderer!: ReturnType<typeof rtlRender>
  const onResult = (result: Result) => { current = result }
  await act(async () => {
    renderer = rtlRender(createElement(Capture, { onResult }))
  })
  return {
    get current() { return current },
    rerender: async () => {
      await act(async () => renderer.rerender(createElement(Capture, { onResult })))
    },
    unmount: async () => {
      await act(async () => renderer.unmount())
    },
  }
}

describe("useCommunityNavigationController", () => {
  beforeEach(() => {
    mocks.pathname.current = "/c/me"
    mocks.search.current = new URLSearchParams()
    mocks.push.mockReset()
    mocks.replace.mockReset()
    mocks.prefetch.mockReset()
    mocks.flushSync.mockClear()
    mocks.frame.current = { ...normalizeCommunityHref("/c/me"), revision: 0 }
    const windowTarget = new EventTarget() as EventTarget & { navigation: EventTarget }
    windowTarget.navigation = new EventTarget()
    vi.stubGlobal("window", windowTarget)
  })

  afterEach(() => vi.unstubAllGlobals())

  it.each(["/c/channels/s2/c2", "/c/channels/s2", "/c/me/dm2", "/c/messages/message2", "/c/me/friends"])("keeps a newer complete target when an older query for %s publishes first", async pathname => {
    const hook = await renderController()
    const previous = `${pathname}?target=old`
    const target = `${pathname}?target=new`
    await act(async () => hook.current.push(previous))
    await act(async () => hook.current.replace(target))
    mocks.pathname.current = pathname
    mocks.search.current = new URLSearchParams("target=old")
    mocks.frame.current = { ...normalizeCommunityHref(pathname), revision: 1 }
    await hook.rerender()
    expect(hook.current.pendingHref).toBe(target)
    expect(hook.current.navigationPending).toBe(true)
    mocks.search.current = new URLSearchParams("target=new")
    await hook.rerender()
    expect(hook.current.pendingHref).toBeNull()
    expect(hook.current.navigationPending).toBe(false)
  })

  it("does not treat published pathname as commit and clears after frame evidence", async () => {
    const hook = await renderController()
    expect(hook.current.navigationPending).toBe(false)
    expect(hook.current.pendingHref).toBeNull()

    await act(async () => hook.current.push("/c/me/friends"))
    expect(mocks.push).toHaveBeenCalledWith("/c/me/friends")
    expect(hook.current.navigationPending).toBe(true)
    expect(hook.current.pendingHref).toBe("/c/me/friends")

    mocks.pathname.current = "/c/me/friends"
    await hook.rerender()
    expect(hook.current.navigationPending).toBe(true)
    expect(hook.current.pendingHref).toBe("/c/me/friends")

    mocks.frame.current = { ...normalizeCommunityHref("/c/me/friends"), revision: 1 }
    await hook.rerender()
    expect(hook.current.navigationPending).toBe(false)
    expect(hook.current.pendingHref).toBeNull()
  })

  it("keeps only rapid B pending when stale A commits before B", async () => {
    const hook = await renderController()
    await act(async () => {
      hook.current.push("/c/channels/s1")
      hook.current.push("/c/channels/s2")
    })
    expect(mocks.push.mock.calls.map(([href]) => href)).toEqual([
      "/c/channels/s1",
      "/c/channels/s2",
    ])
    expect(hook.current.pendingHref).toBe("/c/channels/s2")

    mocks.pathname.current = "/c/channels/s1"
    mocks.frame.current = { ...normalizeCommunityHref("/c/channels/s1"), revision: 1 }
    await hook.rerender()
    expect(hook.current.navigationPending).toBe(true)
    expect(hook.current.pendingHref).toBe("/c/channels/s2")

    mocks.pathname.current = "/c/channels/s2/c2"
    mocks.frame.current = { ...normalizeCommunityHref("/c/channels/s2"), revision: 2 }
    await hook.rerender()
    expect(hook.current.navigationPending).toBe(true)
    expect(hook.current.pendingHref).toBe("/c/channels/s2")
    await act(async () => hook.current.replace("/c/channels/s2/c2"))
    mocks.frame.current = { ...normalizeCommunityHref("/c/channels/s2/c2"), revision: 3 }
    await hook.rerender()
    expect(hook.current.navigationPending).toBe(false)
    expect(hook.current.pendingHref).toBeNull()
  })

  it("uses replace for semantic parent navigation", async () => {
    const hook = await renderController()
    await act(async () => hook.current.replace("/c/channels/s1"))
    expect(mocks.replace).toHaveBeenCalledWith("/c/channels/s1")
    expect(mocks.push).not.toHaveBeenCalled()
    expect(hook.current.pendingHref).toBe("/c/channels/s1")
  })

  it("marks an explicit parent resume without adding browser history", async () => {
    const hook = await renderController()
    await act(async () => hook.current.replace("/c/channels/s1/c1", { resume: true }))
    expect(hook.current.entryIntent).toEqual({ href: "/c/channels/s1/c1", resume: true })
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith("/c/channels/s1/c1")
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it.each(["frame-first", "publication-first"] as const)("keeps the parent resume pending until URL and frame match, %s", async (order) => {
    const parent = "/c/channels/s1/forum"
    mocks.pathname.current = "/c/channels/s1/post"
    mocks.frame.current = { ...normalizeCommunityHref(mocks.pathname.current), revision: 4 }
    const hook = await renderController()
    await act(async () => hook.current.replace(parent, { resume: true }))
    if (order === "frame-first") mocks.frame.current = { ...normalizeCommunityHref(parent), revision: 5 }
    else mocks.pathname.current = parent
    await hook.rerender()
    expect(hook.current.navigationPending).toBe(true)
    expect(hook.current.pendingHref).toBe(parent)
    mocks.pathname.current = parent
    mocks.frame.current = { ...normalizeCommunityHref(parent), revision: 5 }
    await hook.rerender()
    expect(hook.current.navigationPending).toBe(false)
    expect(hook.current.pendingHref).toBeNull()
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith(parent)
    await hook.unmount()
  })

  it("forwards scroll:false without changing target publication or cancellation", async () => {
    const hook = await renderController()
    await act(async () => hook.current.push("/c/channels/s1/post2?msg=m2", { scroll: false }))
    expect(mocks.push).toHaveBeenCalledExactlyOnceWith("/c/channels/s1/post2?msg=m2", { scroll: false })
    expect(hook.current.pendingHref).toBe("/c/channels/s1/post2?msg=m2")
    expect(hook.current.navigationPending).toBe(true)
    await act(async () => hook.current.cancelPendingNavigation())
    expect(hook.current.pendingHref).toBeNull()
    expect(mocks.replace).not.toHaveBeenCalled()
    await hook.unmount()
  })

  it("keeps a same-server root intent pending until the exact root frame commits", async () => {
    mocks.pathname.current = "/c/channels/s1/c1"
    mocks.frame.current = { ...normalizeCommunityHref("/c/channels/s1/c1"), revision: 6 }
    const hook = await renderController()

    await act(async () => hook.current.replace("/c/channels/s1"))
    mocks.pathname.current = "/c/channels/s1"
    await hook.rerender()
    expect(hook.current.pendingHref).toBe("/c/channels/s1")

    mocks.frame.current = { ...normalizeCommunityHref("/c/channels/s1/c1"), revision: 7 }
    await hook.rerender()
    expect(hook.current.pendingHref).toBe("/c/channels/s1")

    mocks.frame.current = { ...normalizeCommunityHref("/c/channels/s1"), revision: 8 }
    await hook.rerender()
    expect(hook.current.pendingHref).toBeNull()
  })

  it("settles same-leaf query and hash targets without a structural frame revision", async () => {
    mocks.pathname.current = "/c/me/friends"
    mocks.frame.current = { ...normalizeCommunityHref("/c/me/friends"), revision: 3 }
    const hook = await renderController()

    await act(async () => hook.current.push("/c/me/friends?b=2&a=1#card"))
    mocks.search.current = new URLSearchParams("a=1&b=2")
    await hook.rerender()
    expect(hook.current.pendingHref).toBeNull()
  })

  it("cancels pending on popstate without synthesizing router history", async () => {
    const hook = await renderController()
    await act(async () => hook.current.push("/c/me/friends"))
    await act(async () => window.dispatchEvent(new Event("popstate")))
    expect(hook.current.pendingHref).toBeNull()
    expect(mocks.replace).not.toHaveBeenCalled()
    expect(mocks.push).toHaveBeenCalledTimes(1)
    await hook.unmount()
  })

  it("commits only the latest async destination", async () => {
    const hook = await renderController()
    let resolveFirst!: (href: string) => void
    let resolveSecond!: (href: string) => void
    const first = new Promise<string>((resolve) => { resolveFirst = resolve })
    const second = new Promise<string>((resolve) => { resolveSecond = resolve })
    let firstResult!: Promise<boolean>
    let secondResult!: Promise<boolean>

    await act(async () => {
      firstResult = hook.current.resolveAndPush(() => first)
      secondResult = hook.current.resolveAndPush(() => second)
    })
    await act(async () => {
      resolveFirst("/c/channels/s1/c1")
      resolveSecond("/c/channels/s2/c2")
      await expect(firstResult).resolves.toBe(false)
      await expect(secondResult).resolves.toBe(true)
    })
    expect(mocks.push).toHaveBeenCalledTimes(1)
    expect(mocks.push).toHaveBeenCalledWith("/c/channels/s2/c2")
    expect(hook.current.pendingHref).toBe("/c/channels/s2/c2")
  })

  it("settles an async resolver that returns the published destination", async () => {
    const hook = await renderController()
    await expect(act(async () => (
      hook.current.resolveAndPush(async () => "/c/me")
    ))).resolves.toBe(true)
    expect(hook.current.navigationPending).toBe(false)
    expect(hook.current.pendingHref).toBeNull()
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it("clears pending destination state on cancellation and async failure", async () => {
    const hook = await renderController()
    await act(async () => hook.current.push("/c/me/friends"))
    expect(hook.current.pendingHref).toBe("/c/me/friends")

    await act(async () => hook.current.cancelPendingNavigation())
    expect(hook.current.navigationPending).toBe(false)
    expect(hook.current.pendingHref).toBeNull()

    await expect(act(async () => {
      await hook.current.resolveAndPush(async () => {
        throw new Error("lookup failed")
      })
    })).rejects.toThrow("lookup failed")
    expect(hook.current.navigationPending).toBe(false)
    expect(hook.current.pendingHref).toBeNull()
  })

  it("does not enter pending state for the committed href", async () => {
    const hook = await renderController()
    await act(async () => hook.current.push("/c/me"))
    expect(mocks.push).not.toHaveBeenCalled()
    expect(hook.current.navigationPending).toBe(false)
    expect(hook.current.pendingHref).toBeNull()
  })

  it.each(["push", "pushImmediate", "replace"] as const)("keeps the admitted entry when idle cancellation precedes same-href %s", async method => {
    const hook = await renderController(), href = "/c/channels/s1/c1"
    await act(async () => hook.current.push(href))
    mocks.pathname.current = href
    mocks.frame.current = { ...normalizeCommunityHref(href), revision: 1 }
    await hook.rerender()
    const admitted = hook.current.entryIntent
    expect(admitted).toEqual({ href })
    mocks.push.mockClear()
    await act(async () => { hook.current.cancelPendingNavigation(); hook.current[method](href) })
    expect(hook.current.entryIntent).toBe(admitted)
    expect(hook.current.navigationPending).toBe(false)
    expect(mocks.push).not.toHaveBeenCalled()
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it.each(["push", "pushImmediate", "replace"] as const)("keeps intentional repeated seq targets with %s", async method => {
    const hook = await renderController()
    const search = "seq=12"
    const href = `/c/channels/s1/c1?${search}`
    await act(async () => hook.current.push(href))
    mocks.pathname.current = "/c/channels/s1/c1"
    mocks.search.current = new URLSearchParams(search)
    mocks.frame.current = { ...normalizeCommunityHref(href), revision: 1 }
    await hook.rerender()
    const previous = hook.current.entryIntent
    mocks.push.mockClear()
    await act(async () => hook.current[method](href))
    expect(hook.current.entryIntent).not.toBe(previous)
    expect(hook.current.entryIntent).toEqual({ href })
    expect(hook.current.navigationPending).toBe(false)
    expect(mocks.push).not.toHaveBeenCalled()
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it("clears a submitted entry on synchronous router failure", async () => {
    const hook = await renderController()
    mocks.push.mockImplementationOnce(() => { throw new Error("router failed") })
    await expect(act(async () => hook.current.push("/c/channels/s1/c1"))).rejects.toThrow("router failed")
    expect(hook.current.entryIntent).toBeNull()
    expect(hook.current.navigationPending).toBe(false)
  })

  it("clears an admitted entry on native history even with no pending navigation", async () => {
    const hook = await renderController(), href = "/c/channels/s1/c1"
    await act(async () => hook.current.push(href))
    mocks.pathname.current = href
    mocks.frame.current = { ...normalizeCommunityHref(href), revision: 1 }
    await hook.rerender()
    expect(hook.current.entryIntent).not.toBeNull()
    await act(async () => window.dispatchEvent(new Event("popstate")))
    expect(hook.current.entryIntent).toBeNull()
  })

  it.each(["push", "replace"] as const)("lets %s to the published route supersede a pending resolver", async (method) => {
    const hook = await renderController()
    let resolve!: (href: string) => void
    const delayed = new Promise<string>((done) => { resolve = done })
    let result!: Promise<boolean>
    await act(async () => {
      result = hook.current.resolveAndPush(() => delayed)
    })

    await act(async () => hook.current[method]("/c/me"))
    await act(async () => {
      resolve("/c/channels/s1/c1")
      await expect(result).resolves.toBe(false)
    })
    expect(mocks[method]).toHaveBeenCalledExactlyOnceWith("/c/me")
    expect(hook.current.navigationPending).toBe(false)
    expect(hook.current.pendingHref).toBeNull()
  })

  it("replaces a submitted pending target with the published route", async () => {
    const hook = await renderController()
    await act(async () => hook.current.push("/c/channels/s1/c1"))
    await act(async () => hook.current.push("/c/me"))
    expect(mocks.push.mock.calls.map(([href]) => href)).toEqual([
      "/c/channels/s1/c1",
      "/c/me",
    ])
    expect(hook.current.navigationPending).toBe(false)
  })

  it("submits the Inbox child target immediately", async () => {
    const hook = await renderController()
    await act(async () => hook.current.pushImmediate("/c/channels/s1/c1"))
    expect(mocks.push).toHaveBeenCalledWith("/c/channels/s1/c1")
  })

  it("prepares Inbox transport before router submission", async () => {
    Object.defineProperty(window, "location", { value: { origin: "https://alook.test", href: "https://alook.test/c/me" } })
    const hook = await renderController(), href = "/c/channels/s1/c1"
    const prepare = vi.fn(() => {
      expect(mocks.push).not.toHaveBeenCalled()
    })
    await act(async () => hook.current.pushImmediate(href, prepare))
    expect(prepare).toHaveBeenCalledOnce()
    expect(mocks.push).toHaveBeenCalledExactlyOnceWith(href)
  })

  it("commits in-app /c history navigation without flushSync or pending limbo while keeping both for non-application routes", async () => {
    const pushState = vi.fn()
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { origin: "https://alook.test", href: "https://alook.test/c/me" },
    })
    Object.defineProperty(window, "history", {
      configurable: true,
      value: { pushState, replaceState: vi.fn() },
    })

    let current!: Result
    let renderer!: ReturnType<typeof rtlRender>
    const onResult = (result: Result) => { current = result }
    await act(async () => {
      renderer = rtlRender(
        createElement(
          CommunityApplicationNavigation.Provider,
          { value: true },
          createElement(Capture, { onResult }),
        ),
      )
    })

    await act(async () => current.push("/c/channels/s1/c1"))
    expect(mocks.flushSync).not.toHaveBeenCalled()
    expect(pushState).toHaveBeenCalledWith(null, "", "/c/channels/s1/c1")
    expect(current.navigationPending).toBe(false)
    expect(current.pendingHref).toBeNull()

    await act(async () => current.pushImmediate("/c/me/dm2"))
    expect(mocks.flushSync).not.toHaveBeenCalled()
    expect(pushState).toHaveBeenCalledWith(null, "", "/c/me/dm2")
    expect(current.navigationPending).toBe(false)
    expect(current.pendingHref).toBeNull()

    const slot = { accountId: "a", tabId: "slot_1" }
    await act(async () => current.pushDesktopTab("/c/me/dm2?seq=7", slot))
    expect(current.entryIntent?.href).toBe("/c/me/dm2?seq=7")
    await act(async () => current.pushDesktopTab("/c/me", slot))
    expect(pushState).toHaveBeenLastCalledWith({ alookDesktopSlot: slot }, "", "/c/me")
    expect(current.entryIntent).toBeNull()
    await act(async () => current.pushDesktopTab("/c/me", null))
    expect(pushState).toHaveBeenLastCalledWith({}, "", "/c/me")
    expect(current.navigationPending).toBe(false)

    await act(async () => current.push("/settings"))
    expect(mocks.flushSync).toHaveBeenCalledTimes(1)
    expect(mocks.push).toHaveBeenCalledWith("/settings")
    expect(current.navigationPending).toBe(true)
    expect(current.pendingHref).toBe("/settings")

    await act(async () => renderer.unmount())
  })

  it("keeps push, pushImmediate, replace, and resolveAndPush referentially stable across channel route commits", async () => {
    mocks.pathname.current = "/c/channels/s1/c1"
    mocks.frame.current = { ...normalizeCommunityHref("/c/channels/s1/c1"), revision: 1 }
    const hook = await renderController()
    const initialPush = hook.current.push
    const initialPushImmediate = hook.current.pushImmediate
    const initialReplace = hook.current.replace
    const initialResolveAndPush = hook.current.resolveAndPush

    mocks.pathname.current = "/c/channels/s1/c2"
    mocks.frame.current = { ...normalizeCommunityHref("/c/channels/s1/c2"), revision: 2 }
    await hook.rerender()
    expect(hook.current.push).toBe(initialPush)
    expect(hook.current.pushImmediate).toBe(initialPushImmediate)
    expect(hook.current.replace).toBe(initialReplace)
    expect(hook.current.resolveAndPush).toBe(initialResolveAndPush)
  })

  it("tracks and unwinds mobileReturnHref across push, pushImmediate, resolveAndPush, resume replace, and list roots", async () => {
    const hook = await renderController()
    expect(hook.current.mobileReturnHref).toBeNull()

    // /c/me -> /c/me/dm1 -> /c/me/thread1?seq=9
    await act(async () => hook.current.push("/c/me/dm1"))
    expect(hook.current.mobileReturnHref).toBe("/c/me")
    mocks.pathname.current = "/c/me/dm1"
    mocks.frame.current = { ...normalizeCommunityHref("/c/me/dm1"), revision: 1 }
    await hook.rerender()
    expect(hook.current.mobileReturnHref).toBe("/c/me")

    await act(async () => hook.current.pushImmediate("/c/me/thread1?seq=9"))
    expect(hook.current.mobileReturnHref).toBe("/c/me/dm1")
    mocks.pathname.current = "/c/me/thread1"
    mocks.search.current = new URLSearchParams("seq=9")
    mocks.frame.current = { ...normalizeCommunityHref("/c/me/thread1"), revision: 2 }
    await hook.rerender()
    expect(hook.current.mobileReturnHref).toBe("/c/me/dm1")

    // Same-leaf query cleanup must preserve mobileReturnHref.
    await act(async () => hook.current.replace("/c/me/thread1"))
    mocks.search.current = new URLSearchParams()
    await hook.rerender()
    expect(hook.current.mobileReturnHref).toBe("/c/me/dm1")

    // Async jump via resolveAndPush into a server thread preserves previous screen.
    await act(async () => {
      await expect(hook.current.resolveAndPush(async () => "/c/channels/s1/t1?seq=3")).resolves.toBe(true)
    })
    expect(hook.current.mobileReturnHref).toBe("/c/me/thread1")
    mocks.pathname.current = "/c/channels/s1/t1"
    mocks.search.current = new URLSearchParams("seq=3")
    mocks.frame.current = { ...normalizeCommunityHref("/c/channels/s1/t1"), revision: 3 }
    await hook.rerender()
    expect(hook.current.mobileReturnHref).toBe("/c/me/thread1")

    // Unwind step by step via resume replace: t1 -> thread1 -> dm1 -> /c/me (list root clears stack).
    await act(async () => hook.current.replace("/c/me/thread1", { resume: true }))
    expect(hook.current.mobileReturnHref).toBe("/c/me/dm1")
    mocks.pathname.current = "/c/me/thread1"
    mocks.search.current = new URLSearchParams()
    mocks.frame.current = { ...normalizeCommunityHref("/c/me/thread1"), revision: 4 }
    await hook.rerender()
    expect(hook.current.mobileReturnHref).toBe("/c/me/dm1")

    await act(async () => hook.current.replace("/c/me/dm1", { resume: true }))
    expect(hook.current.mobileReturnHref).toBe("/c/me")
    mocks.pathname.current = "/c/me/dm1"
    mocks.frame.current = { ...normalizeCommunityHref("/c/me/dm1"), revision: 5 }
    await hook.rerender()
    expect(hook.current.mobileReturnHref).toBe("/c/me")

    await act(async () => hook.current.replace("/c/me", { resume: true }))
    mocks.pathname.current = "/c/me"
    mocks.frame.current = { ...normalizeCommunityHref("/c/me"), revision: 6 }
    await hook.rerender()
    expect(hook.current.mobileReturnHref).toBeNull()
    await hook.unmount()
  })

  it("rewinds mobileReturnHref on popstate and clears on synchronous push failure", async () => {
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { pathname: "/c/me/dm1", origin: "https://alook.test", href: "https://alook.test/c/me/dm1" },
    })
    const hook = await renderController()
    await act(async () => hook.current.push("/c/me/dm1"))
    mocks.pathname.current = "/c/me/dm1"
    mocks.frame.current = { ...normalizeCommunityHref("/c/me/dm1"), revision: 1 }
    await hook.rerender()

    await act(async () => hook.current.push("/c/me/thread1"))
    mocks.pathname.current = "/c/me/thread1"
    mocks.frame.current = { ...normalizeCommunityHref("/c/me/thread1"), revision: 2 }
    await hook.rerender()
    expect(hook.current.mobileReturnHref).toBe("/c/me/dm1")

    // Browser back to /c/me/dm1 pops thread1 and restores dm1's /c/me return target.
    await act(async () => window.dispatchEvent(new Event("popstate")))
    mocks.pathname.current = "/c/me/dm1"
    mocks.frame.current = { ...normalizeCommunityHref("/c/me/dm1"), revision: 3 }
    await hook.rerender()
    expect(hook.current.mobileReturnHref).toBe("/c/me")

    // Synchronous push failure rolls back the stack cleanly.
    mocks.push.mockImplementationOnce(() => { throw new Error("router failed") })
    await expect(act(async () => hook.current.push("/c/me/thread2"))).rejects.toThrow("router failed")
    expect(hook.current.mobileReturnHref).toBe("/c/me")
    await hook.unmount()
  })
})
