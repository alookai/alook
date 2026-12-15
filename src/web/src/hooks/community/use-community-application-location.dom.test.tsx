import { useEffect, useInsertionEffect } from "react"
import { renderToString } from "react-dom/server"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, render, waitFor } from "@/test/react-dom-harness"
import { CommunityApplicationNavigation } from "@/contexts/community/application-navigation"
import { commitCommunityApplicationHistory, readCommunityApplicationHref } from "@/lib/community/navigation/application-location"
import {
  useCommunityApplicationHref,
  useCommunityApplicationLocation,
  useCommunityApplicationPathname,
} from "./use-community-application-location"

const mocks = vi.hoisted(() => ({
  pathname: "/c/me/friends",
  search: "",
}))

vi.mock("next/navigation", () => ({
  usePathname: () => mocks.pathname,
  useSearchParams: () => new URLSearchParams(mocks.search),
}))

describe("useCommunityApplicationLocation", () => {
  beforeEach(() => {
    mocks.pathname = "/c/me/friends"
    mocks.search = ""
    window.history.replaceState(null, "", "/c/me/friends")
  })

  it("defers pushState/replaceState publication to post-paint macrotask without torn reads while updating popstate immediately", async () => {
    const snapshots: Array<{ href: string; pathname: string; search: string; seq: string | null; onlyPathname: string; onlyHref: string }> = []
    function Probe() {
      const location = useCommunityApplicationLocation()
      const onlyPathname = useCommunityApplicationPathname()
      const onlyHref = useCommunityApplicationHref()
      snapshots.push({
        href: location.href,
        pathname: location.pathname,
        search: location.search,
        seq: location.searchParams.get("seq"),
        onlyPathname,
        onlyHref,
      })
      return null
    }

    const pushSpy = vi.spyOn(window.history, "pushState")
    const replaceSpy = vi.spyOn(window.history, "replaceState")
    const addListenerSpy = vi.spyOn(window, "addEventListener")
    const removeListenerSpy = vi.spyOn(window, "removeEventListener")

    const view = render(
      <CommunityApplicationNavigation value={true}>
        <Probe />
      </CommunityApplicationNavigation>,
    )

    expect(snapshots.at(-1)).toEqual({
      href: "/c/me/friends",
      pathname: "/c/me/friends",
      search: "",
      seq: null,
      onlyPathname: "/c/me/friends",
      onlyHref: "/c/me/friends",
    })
    expect(addListenerSpy).toHaveBeenCalledWith("popstate", expect.any(Function))

    const renderCountBeforePush = snapshots.length
    act(() => {
      commitCommunityApplicationHistory("push", "/c/me/dm-42?seq=7&tab=files#message-7")
    })
    expect(pushSpy).toHaveBeenCalledWith(null, "", "/c/me/dm-42?seq=7&tab=files#message-7")
    expect(window.location.pathname + window.location.search).toBe("/c/me/dm-42?seq=7&tab=files")
    expect(snapshots.length).toBe(renderCountBeforePush)
    expect(readCommunityApplicationHref()).toBe("/c/me/friends")

    await waitFor(() => {
      expect(snapshots.at(-1)).toEqual({
        href: "/c/me/dm-42?seq=7&tab=files",
        pathname: "/c/me/dm-42",
        search: "seq=7&tab=files",
        seq: "7",
        onlyPathname: "/c/me/dm-42",
        onlyHref: "/c/me/dm-42?seq=7&tab=files",
      })
    })

    const renderCountBeforeReplace = snapshots.length
    act(() => {
      commitCommunityApplicationHistory("replace", "/c/me/dm-42?")
    })
    expect(replaceSpy).toHaveBeenCalledWith(null, "", "/c/me/dm-42?")
    expect(snapshots.length).toBe(renderCountBeforeReplace)

    await waitFor(() => {
      expect(snapshots.at(-1)).toEqual({
        href: "/c/me/dm-42",
        pathname: "/c/me/dm-42",
        search: "",
        seq: null,
        onlyPathname: "/c/me/dm-42",
        onlyHref: "/c/me/dm-42",
      })
    })

    window.history.replaceState(null, "", "/c/channels/s1/c1?seq=9")
    act(() => {
      window.dispatchEvent(new Event("popstate"))
    })
    expect(snapshots.at(-1)).toEqual({
      href: "/c/channels/s1/c1?seq=9",
      pathname: "/c/channels/s1/c1",
      search: "seq=9",
      seq: "9",
      onlyPathname: "/c/channels/s1/c1",
      onlyHref: "/c/channels/s1/c1?seq=9",
    })

    view.unmount()
    expect(removeListenerSpy).toHaveBeenCalledWith("popstate", expect.any(Function))
    pushSpy.mockRestore()
    replaceSpy.mockRestore()
    addListenerSpy.mockRestore()
    removeListenerSpy.mockRestore()
  })

  it("coalesces rapid in-app history writes into one post-paint publish and flushes hidden tabs via setTimeout", async () => {
    const observed: string[] = []
    function Probe() {
      observed.push(useCommunityApplicationHref())
      return null
    }

    const view = render(
      <CommunityApplicationNavigation value={true}>
        <Probe />
      </CommunityApplicationNavigation>,
    )
    expect(observed).toEqual(["/c/me/friends"])

    act(() => {
      commitCommunityApplicationHistory("push", "/c/channels/s1/c1")
      commitCommunityApplicationHistory("push", "/c/channels/s1/c2")
    })
    expect(observed).toEqual(["/c/me/friends"])

    await waitFor(() => {
      expect(observed.at(-1)).toBe("/c/channels/s1/c2")
    })
    expect(observed).toEqual(["/c/me/friends", "/c/channels/s1/c2"])

    const rafSpy = vi.spyOn(window, "requestAnimationFrame")
    const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState")
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" })
    try {
      act(() => {
        commitCommunityApplicationHistory("push", "/c/me/dm-hidden")
      })
      expect(rafSpy).not.toHaveBeenCalled()
      await waitFor(() => {
        expect(observed.at(-1)).toBe("/c/me/dm-hidden")
      })
    } finally {
      if (originalVisibility) Object.defineProperty(document, "visibilityState", originalVisibility)
      else delete (document as { visibilityState?: string }).visibilityState
      rafSpy.mockRestore()
      view.unmount()
    }
  })

  it("falls back completely to Next.js hooks when CommunityApplicationNavigation is false", () => {
    mocks.pathname = "/c/me/bots"
    mocks.search = "filter=active"
    window.history.replaceState(null, "", "/c/me/friends")

    let observedHref = ""
    let observedPathname = ""
    function Probe() {
      observedHref = useCommunityApplicationHref()
      observedPathname = useCommunityApplicationPathname()
      return null
    }

    const view = render(<Probe />)
    expect(observedHref).toBe("/c/me/bots?filter=active")
    expect(observedPathname).toBe("/c/me/bots")

    act(() => {
      commitCommunityApplicationHistory("push", "/c/me/dm-9")
    })
    expect(observedHref).toBe("/c/me/bots?filter=active")
    expect(observedPathname).toBe("/c/me/bots")

    mocks.pathname = "/c/me/machines"
    mocks.search = ""
    view.rerender(<Probe />)
    expect(observedHref).toBe("/c/me/machines")
    expect(observedPathname).toBe("/c/me/machines")
  })

  it("falls back to Next.js hooks when window.location is not a community application path", async () => {
    mocks.pathname = "/c/me/machines"
    mocks.search = "tab=pair"
    window.history.replaceState(null, "", "/")

    let observedHref = ""
    let observedPathname = ""
    function Probe() {
      observedHref = useCommunityApplicationHref()
      observedPathname = useCommunityApplicationPathname()
      return null
    }

    const view = render(
      <CommunityApplicationNavigation value={true}>
        <Probe />
      </CommunityApplicationNavigation>,
    )
    expect(observedHref).toBe("/c/me/machines?tab=pair")
    expect(observedPathname).toBe("/c/me/machines")

    act(() => {
      commitCommunityApplicationHistory("replace", "/c/invite/token-1")
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30))
    })
    expect(observedHref).toBe("/c/me/machines?tab=pair")
    expect(observedPathname).toBe("/c/me/machines")
    view.unmount()
  })

  it("uses the Next.js snapshot during SSR renderToString", () => {
    mocks.pathname = "/c/channels/s1/c1"
    mocks.search = "seq=5"
    window.history.replaceState(null, "", "/c/me/friends")

    function Probe() {
      const { href, pathname, searchParams } = useCommunityApplicationLocation()
      return <output>{`${href}|${pathname}|${searchParams.get("seq")}`}</output>
    }

    const html = renderToString(
      <CommunityApplicationNavigation value={true}>
        <Probe />
      </CommunityApplicationNavigation>,
    )
    expect(html).toContain("/c/channels/s1/c1?seq=5|/c/channels/s1/c1|5")
  })

  it("keeps href and searchParams references stable when Next.js hooks catch up later", async () => {
    const effectRuns = vi.fn()
    const observedParams: unknown[] = []

    function Probe() {
      const { href, pathname, searchParams } = useCommunityApplicationLocation()
      observedParams.push(searchParams)
      useEffect(() => {
        effectRuns(href, pathname, searchParams.toString())
      }, [href, pathname, searchParams])
      return null
    }

    const view = render(
      <CommunityApplicationNavigation value={true}>
        <Probe />
      </CommunityApplicationNavigation>,
    )
    expect(effectRuns).toHaveBeenCalledTimes(1)

    act(() => {
      commitCommunityApplicationHistory("push", "/c/me/dm-7?seq=12")
    })
    expect(effectRuns).toHaveBeenCalledTimes(1)

    await waitFor(() => {
      expect(effectRuns).toHaveBeenCalledTimes(2)
    })
    expect(effectRuns).toHaveBeenLastCalledWith("/c/me/dm-7?seq=12", "/c/me/dm-7", "seq=12")
    const paramsAfterPublish = observedParams.at(-1)

    mocks.pathname = "/c/me/dm-7"
    mocks.search = "seq=12"
    view.rerender(
      <CommunityApplicationNavigation value={true}>
        <Probe />
      </CommunityApplicationNavigation>,
    )
    expect(observedParams.at(-1)).toBe(paramsAfterPublish)
    expect(effectRuns).toHaveBeenCalledTimes(2)
  })

  it("reconciles after a 2-phase external Next.js router.replace commit without double-committing when already synced", async () => {
    mocks.pathname = "/c/me"
    mocks.search = ""
    window.history.replaceState(null, "", "/c/me")

    const observed: Array<{ href: string; onlyHref: string; onlyPathname: string }> = []
    const effectRuns = vi.fn()

    function NextHistoryUpdater({ url }: { url: string | null }) {
      useInsertionEffect(() => {
        if (url) window.history.replaceState(null, "", url)
      }, [url])
      return null
    }

    function Probe() {
      const location = useCommunityApplicationLocation()
      const onlyHref = useCommunityApplicationHref()
      const onlyPathname = useCommunityApplicationPathname()
      observed.push({ href: location.href, onlyHref, onlyPathname })
      useEffect(() => {
        effectRuns(location.href, onlyPathname)
      }, [location.href, onlyPathname])
      return null
    }

    const view = render(
      <CommunityApplicationNavigation value={true}>
        <NextHistoryUpdater url={null} />
        <Probe />
      </CommunityApplicationNavigation>,
    )
    expect(observed.at(-1)).toEqual({
      href: "/c/me",
      onlyHref: "/c/me",
      onlyPathname: "/c/me",
    })
    expect(effectRuns).toHaveBeenCalledTimes(1)

    mocks.pathname = "/c/me/machines"
    mocks.search = "tab=pair"
    act(() => {
      view.rerender(
        <CommunityApplicationNavigation value={true}>
          <NextHistoryUpdater url="/c/me/machines?tab=pair" />
          <Probe />
        </CommunityApplicationNavigation>,
      )
    })

    expect(window.location.pathname + window.location.search).toBe("/c/me/machines?tab=pair")
    expect(observed.at(-1)).toEqual({
      href: "/c/me/machines?tab=pair",
      onlyHref: "/c/me/machines?tab=pair",
      onlyPathname: "/c/me/machines",
    })
    expect(effectRuns).toHaveBeenCalledTimes(2)
    expect(effectRuns).toHaveBeenLastCalledWith("/c/me/machines?tab=pair", "/c/me/machines")

    act(() => {
      commitCommunityApplicationHistory("push", "/c/me/dm-88")
    })
    expect(effectRuns).toHaveBeenCalledTimes(2)
    await waitFor(() => {
      expect(effectRuns).toHaveBeenCalledTimes(3)
    })
    expect(effectRuns).toHaveBeenLastCalledWith("/c/me/dm-88", "/c/me/dm-88")

    mocks.pathname = "/c/me/dm-88"
    mocks.search = ""
    act(() => {
      view.rerender(
        <CommunityApplicationNavigation value={true}>
          <NextHistoryUpdater url={null} />
          <Probe />
        </CommunityApplicationNavigation>,
      )
    })
    expect(effectRuns).toHaveBeenCalledTimes(3)
    view.unmount()
  })
})
