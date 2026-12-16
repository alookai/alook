import { StrictMode, useCallback, useEffect, useInsertionEffect } from "react"
import { renderToString } from "react-dom/server"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, render } from "@/test/react-dom-harness"
import { CommunityApplicationNavigation } from "@/contexts/community/application-navigation"
import {
  commitCommunityApplicationHistory,
  notifyCommunityApplicationLocation,
  readCommunityApplicationHref,
  readCommunityApplicationLocationSnapshot,
  subscribeCommunityApplicationLocation,
  type CommunityApplicationLocationSnapshot,
} from "@/lib/community/navigation/application-location"
import { communityServerId } from "@/lib/community/navigation/community-route"
import {
  useCommunityApplicationHref,
  useCommunityApplicationLocation,
  useCommunityApplicationPathname,
  useCommunityApplicationPathnameSelector,
  useCommunityApplicationSelector,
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

  it("publishes pushState, replaceState, and popstate synchronously in a single batch without post-paint deferral", () => {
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
    const rafSpy = vi.spyOn(window, "requestAnimationFrame")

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
    expect(readCommunityApplicationHref()).toBe("/c/me/dm-42?seq=7&tab=files")
    expect(rafSpy).not.toHaveBeenCalled()
    expect(snapshots.length).toBe(renderCountBeforePush + 1)
    expect(snapshots.at(-1)).toEqual({
      href: "/c/me/dm-42?seq=7&tab=files",
      pathname: "/c/me/dm-42",
      search: "seq=7&tab=files",
      seq: "7",
      onlyPathname: "/c/me/dm-42",
      onlyHref: "/c/me/dm-42?seq=7&tab=files",
    })

    const renderCountBeforeReplace = snapshots.length
    act(() => {
      commitCommunityApplicationHistory("replace", "/c/me/dm-42?")
    })
    expect(replaceSpy).toHaveBeenCalledWith(null, "", "/c/me/dm-42?")
    expect(snapshots.length).toBe(renderCountBeforeReplace + 1)
    expect(snapshots.at(-1)).toEqual({
      href: "/c/me/dm-42",
      pathname: "/c/me/dm-42",
      search: "",
      seq: null,
      onlyPathname: "/c/me/dm-42",
      onlyHref: "/c/me/dm-42",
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
    rafSpy.mockRestore()
  })

  it("batches rapid in-app history writes in one commit, ignores identical rewrites, and avoids rAF even when hidden", () => {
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
    expect(observed).toEqual(["/c/me/friends", "/c/channels/s1/c2"])

    const listener = vi.fn()
    const unsubscribe = subscribeCommunityApplicationLocation(listener)
    act(() => {
      commitCommunityApplicationHistory("replace", "/c/channels/s1/c2")
      notifyCommunityApplicationLocation()
    })
    expect(listener).not.toHaveBeenCalled()
    expect(observed).toEqual(["/c/me/friends", "/c/channels/s1/c2"])
    unsubscribe()

    const rafSpy = vi.spyOn(window, "requestAnimationFrame")
    const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState")
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" })
    try {
      act(() => {
        commitCommunityApplicationHistory("push", "/c/me/dm-hidden")
      })
      expect(rafSpy).not.toHaveBeenCalled()
      expect(observed).toEqual(["/c/me/friends", "/c/channels/s1/c2", "/c/me/dm-hidden"])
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

  it("falls back to Next.js hooks when window.location is not a community application path", () => {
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
      const selectedSeq = useCommunityApplicationSelector(
        (snapshot) => {
          const idx = snapshot.href.indexOf("?")
          return idx === -1 ? null : new URLSearchParams(snapshot.href.slice(idx + 1)).get("seq")
        },
        (_nextPath, nextParams) => nextParams.get("seq"),
      )
      const selectedServer = useCommunityApplicationPathnameSelector(communityServerId)
      return <output>{`${href}|${pathname}|${searchParams.get("seq")}|${selectedSeq}|${selectedServer}`}</output>
    }

    const html = renderToString(
      <CommunityApplicationNavigation value={true}>
        <Probe />
      </CommunityApplicationNavigation>,
    )
    expect(html).toContain("/c/channels/s1/c1?seq=5|/c/channels/s1/c1|5|5|s1")
  })

  it("keeps href and searchParams references stable and avoids redundant notifications when Next.js hooks catch up later", () => {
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
    expect(effectRuns).toHaveBeenCalledTimes(2)
    expect(effectRuns).toHaveBeenLastCalledWith("/c/me/dm-7?seq=12", "/c/me/dm-7", "seq=12")
    const paramsAfterPublish = observedParams.at(-1)

    const externalListener = vi.fn()
    const unsubscribe = subscribeCommunityApplicationLocation(externalListener)
    mocks.pathname = "/c/me/dm-7"
    mocks.search = "seq=12"
    act(() => {
      view.rerender(
        <CommunityApplicationNavigation value={true}>
          <Probe />
        </CommunityApplicationNavigation>,
      )
    })
    expect(externalListener).not.toHaveBeenCalled()
    expect(observedParams.at(-1)).toBe(paramsAfterPublish)
    expect(effectRuns).toHaveBeenCalledTimes(2)
    unsubscribe()
    view.unmount()
  })

  it("preserves legitimate null selector results without falling back to stale Next.js params and skips unrelated re-renders", () => {
    mocks.pathname = "/c/channels/s1/c1"
    mocks.search = "seq=9"
    window.history.replaceState(null, "", "/c/channels/s1/c1?seq=9")

    const preFirst = readCommunityApplicationLocationSnapshot()
    const preSecond = readCommunityApplicationLocationSnapshot()
    expect(preFirst).toBe(preSecond)

    const seqRenders: Array<string | null> = []
    const serverRenders: Array<string | null> = []

    function SeqProbe() {
      const selectAppSeq = useCallback((snapshot: CommunityApplicationLocationSnapshot) => {
        const idx = snapshot.href.indexOf("?")
        return idx === -1 ? null : new URLSearchParams(snapshot.href.slice(idx + 1)).get("seq")
      }, [])
      const selectFallbackSeq = useCallback(
        (_nextPath: string, nextParams: Pick<URLSearchParams, "get">) => nextParams.get("seq"),
        [],
      )
      const seq = useCommunityApplicationSelector(selectAppSeq, selectFallbackSeq)
      seqRenders.push(seq)
      return null
    }

    function ServerProbe() {
      const serverId = useCommunityApplicationPathnameSelector(communityServerId)
      serverRenders.push(serverId)
      return null
    }

    const view = render(
      <StrictMode>
        <CommunityApplicationNavigation value={true}>
          <SeqProbe />
          <ServerProbe />
        </CommunityApplicationNavigation>
      </StrictMode>,
    )

    expect(seqRenders.at(-1)).toBe("9")
    expect(serverRenders.at(-1)).toBe("s1")

    const serverRenderCountBeforeStrip = serverRenders.length
    act(() => {
      commitCommunityApplicationHistory("replace", "/c/channels/s1/c1")
    })
    expect(seqRenders.at(-1)).toBeNull()
    expect(serverRenders.length).toBe(serverRenderCountBeforeStrip)

    const seqRenderCountBeforeChannelSwitch = seqRenders.length
    act(() => {
      commitCommunityApplicationHistory("push", "/c/channels/s1/c2")
    })
    expect(seqRenders.length).toBe(seqRenderCountBeforeChannelSwitch)
    expect(serverRenders.length).toBe(serverRenderCountBeforeStrip)

    act(() => {
      commitCommunityApplicationHistory("push", "/c/me/friends")
    })
    expect(serverRenders.at(-1)).toBeNull()

    view.unmount()
  })

  it("reconciles after a 2-phase external Next.js router.replace commit without double-committing when already synced", () => {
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
    expect(effectRuns).toHaveBeenCalledTimes(3)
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
