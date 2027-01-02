import { dmListRowFixture } from "@/test/community-resource-fixtures"
import React, { useLayoutEffect, type PropsWithChildren } from "react"
import { useCommunityRuntime } from "@/stores/community/runtime"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, screen, setupUser, waitFor } from "@/test/react-dom-harness"
import { renderCommunity, renderCommunityHook } from "@/test/community-owner-harness"
import { DmRoute } from "./dm-route"
import { useReportSkeletonVisibility, useSuppressHydratedSkeleton } from "@/hooks/use-pending-skeleton-host"
import { useChannelMetadata } from "@/hooks/community/use-channel-metadata"
import { COMMUNITY_CONTRACT_HEADER, BUSINESS_SCHEMA_VERSION, CommunityReadErrorSchema } from "@alook/shared"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { ingestDms } from "@/lib/community-db/sync"
import { CommunityRouteContext, type CommunityNavigationController } from "@/contexts/community/route-frame"
import { DesktopSlotContext, DesktopTabsActionsContext } from "@/contexts/community/desktop-tabs"
import { MobilePageBackContext, type MobilePageBack } from "@/contexts/community/mobile-page-back"
import { normalizeCommunityHref } from "@/lib/community/navigation/community-route"

function RouteUi({ children }: PropsWithChildren) {
  const runtime = useCommunityRuntime()
  useLayoutEffect(() => {
    runtime.ui.actions.registerUiHandlers({
      cancelPendingNavigation: mocks.cancel,
      ...(mocks.goBackMobile ? { goBackMobile: mocks.goBackMobile } : {}),
    })
  }, [runtime])
  return children
}
function render(node: React.ReactNode) {
  return renderCommunity(node, { wrapper: RouteUi })
}

const mocks = vi.hoisted(() => ({
  realMetadata: false,
  verification: { status: "pending", identityKnown: false, retrying: false, retry: vi.fn(), denialCode: undefined as import("@/lib/errors").CommunityApiError["code"] | undefined },
  breakpoint: "desktop",
  last: "dm-a",
  cold: false,
  dmLoading: false,
  push: vi.fn(),
  replace: vi.fn(),
  goBackMobile: null as null | ((parentPath?: string) => void),
  clear: vi.fn(), purge: vi.fn(), cancel: vi.fn(), consume: vi.fn(),
}))
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mocks.push, replace: mocks.replace }) }))
vi.mock("@/contexts/community/current-user", () => ({
  useCurrentUser: () => ({ id: "viewer" }),
  useOptionalCurrentUserId: () => "viewer",
}))
vi.mock("@/hooks/use-mobile", () => ({
  useBreakpoint: () => mocks.breakpoint,
  useIsMobile: () => mocks.breakpoint === "mobile",
}))
vi.mock("@/hooks/community/use-channel-metadata", async importOriginal => {
  const actual=await importOriginal<typeof import("@/hooks/community/use-channel-metadata")>()
  return {...actual,useChannelMetadata:(...args:Parameters<typeof actual.useChannelMetadata>)=>mocks.realMetadata ? actual.useChannelMetadata(...args) : mocks.verification}
})
vi.mock("@/stores/community", async (importOriginal) => ({ ...await importOriginal<typeof import("@/stores/community")>(), useCommunityStore: { getState: () => ({ uiHandlers: { cancelPendingNavigation: mocks.cancel } }) } }))
vi.mock("@/lib/community-db/sync", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/community-db/sync")>(), purgeCommunityChannel: mocks.purge }))
vi.mock("@/lib/community/navigation/last-me-location", () => ({ ME_ROOT: "/c/me", getLastMeLeaf: () => mocks.last, clearLastMeLocation: () => { mocks.clear(); mocks.last = "" } }))
vi.mock("@/lib/community/navigation/last-community-route", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/community/navigation/last-community-route")>(),
  COMMUNITY_COLD_ENTRY_FALLBACK: "/c/me/bots",
  consumeCommunityColdEntryFailure: (...args: unknown[]) => {
    mocks.consume(...args)
    const cold = mocks.cold
    mocks.cold = false
    return cold
  },
}))
vi.mock("./dm-view", () => ({
  DmView: ({ dmId }: { dmId: string }) => {
    useReportSkeletonVisibility(mocks.dmLoading)
    const suppressSkeleton = useSuppressHydratedSkeleton()
    return React.createElement(
      "main",
      { "data-channel-id": dmId },
      mocks.dmLoading && !suppressSkeleton
        ? React.createElement("div", { "data-skeleton-group": "true" }, "inner-skeleton")
        : dmId,
    )
  },
}))
vi.mock("./dm-loading-frame", () => ({
  DmLoadingFrame: ({ reserveBackSlot }: { reserveBackSlot: boolean }) =>
    React.createElement("div", { "data-testid": "dm-pending", "data-skeleton-group": "true", "data-back": String(reserveBackSlot) }),
}))
vi.mock("./dm-route-error-frame", () => ({ DmRouteErrorFrame: ({ onRetry, retrying, reserveBackSlot }: { onRetry: () => void; retrying: boolean; reserveBackSlot?: boolean }) => React.createElement("button", { onClick: onRetry, disabled: retrying, "data-back": String(reserveBackSlot) }, "Retry") }))
const threadSurfaceProps = vi.hoisted(() => ({ last: null as Record<string, unknown> | null, toast: vi.fn() }))
vi.mock("../thread-channel-surface", () => ({
  ThreadChannelSurface: (props: Record<string, unknown>) => {
    threadSurfaceProps.last = props
    return React.createElement("div", { "data-testid": "sidechat-surface", "data-is-dm-sidechat": String(Boolean(props.isDmSidechat)) })
  },
}))
vi.mock("sonner", () => ({ toast: (...args: unknown[]) => threadSurfaceProps.toast(...args) }))
vi.mock("@/hooks/community/use-group-dm-thread-route", () => ({
  useGroupDmThreadRouteLifecycle: () => ({ anchorSeq: null }),
}))

afterEach(()=>vi.unstubAllGlobals())
beforeEach(() => {
  mocks.realMetadata=false
  mocks.verification.denialCode=undefined
  mocks.verification.status = "pending"
  mocks.verification.identityKnown = false
  mocks.verification.retrying = false
  mocks.breakpoint = "desktop"
  mocks.last = "dm-a"
  mocks.cold = false
  mocks.dmLoading = false
  mocks.goBackMobile = null
  for (const callback of [
    mocks.push,
    mocks.replace,
    mocks.clear,
    mocks.purge,
    mocks.cancel,
    mocks.consume,
    mocks.verification.retry,
  ]) {
    callback.mockClear()
  }
})

describe("DM target main owns identity, retry and fallback", () => {
  it.each(["pending", "retryable-error", "denied"])("keeps canonical DM presentation while entry is %s without granting read permission", async status => {
    const owner = renderCommunityHook(() => useOptionalCommunityDbRegistry()).result.current!
    await act(async () => { ingestDms(owner, { conversations: [dmListRowFixture({ id: "dm-a", userId: "peer", name: "Peer", discriminator: "0042", avatar: "/avatar", avatarVersion: 1, status: "offline", preview: "" })] }) })
    mocks.verification.status = status
    expect(mocks.verification.identityKnown).toBe(false)
    const route = render(React.createElement(DmRoute, { dmId: "dm-a" }))
    await waitFor(() => expect(route.container.querySelector("main")).toHaveAttribute("data-channel-id", "dm-a"))
    expect(screen.queryByTestId("dm-pending")).toBeNull()
    expect(mocks.replace).not.toHaveBeenCalled()
    expect(mocks.clear).not.toHaveBeenCalled()
    expect(mocks.verification.identityKnown).toBe(false)
  })

  it("reserves the target frame on mobile and mounts only the qualified explicit ID", () => {
    mocks.breakpoint = "mobile"
    const route = render(React.createElement(DmRoute, { dmId: "dm-a" }))
    expect(screen.getByTestId("dm-pending")).toHaveAttribute("data-back", "true")
    expect(route.container.querySelector("main")).toBeNull()
    expect(mocks.replace).not.toHaveBeenCalled()
    mocks.verification.status = "readable"
    route.rerender(React.createElement(DmRoute, { dmId: "dm-b" }))
    expect(route.container.querySelector("main")).toHaveAttribute("data-channel-id", "dm-b")
    expect(route.container.textContent).not.toContain("dm-a")
  })

  it("keeps a known DM mounted during position wait and terminal denial", () => {
    mocks.verification.identityKnown = true
    const route = render(React.createElement(DmRoute, { dmId: "dm-a" }))
    const frame = route.container.querySelector("main")
    expect(frame).toHaveAttribute("data-channel-id", "dm-a")
    mocks.verification.status = "denied"
    route.rerender(React.createElement(DmRoute, { dmId: "dm-a" }))
    expect(route.container.querySelector("main")).toBe(frame)
    expect(screen.queryByTestId("dm-pending")).toBeNull()
    expect(mocks.replace).not.toHaveBeenCalled()
    expect(mocks.clear).not.toHaveBeenCalled()
  })

  it("keeps a transient error at the target and retries its resource without changing memory", async () => {
    mocks.verification.status = "retryable-error"
    render(React.createElement(DmRoute, { dmId: "dm-a" }))
    await setupUser().click(screen.getByRole("button", { name: "Retry" }))
    expect(mocks.verification.retry).toHaveBeenCalledOnce()
    expect(mocks.replace).not.toHaveBeenCalled()
    expect(mocks.clear).not.toHaveBeenCalled()
  })

  it("does not replace or clear memory for a denied pending target before route publication", () => {
    mocks.verification.status = "denied"
    const view = render(React.createElement(DmRoute, { dmId: "dm-a", routeCommitted: false }))
    expect(mocks.replace).not.toHaveBeenCalled()
    expect(mocks.clear).not.toHaveBeenCalled()
    expect(mocks.cancel).not.toHaveBeenCalled()
    view.rerender(React.createElement(DmRoute, { dmId: "dm-a", routeCommitted: true }))
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith("/c/me")
    expect(mocks.clear).toHaveBeenCalledOnce()
  })

  it.each([false, true])("exits an unknown denied target and retires only matching last memory, cold=%s", (cold) => {
    mocks.verification.status = "denied"
    mocks.cold = cold
    render(React.createElement(DmRoute, { dmId: "dm-a" }))
    expect(mocks.purge).not.toHaveBeenCalled()
    expect(mocks.clear).toHaveBeenCalledOnce()
    expect(mocks.cancel).toHaveBeenCalledOnce()
    expect(mocks.consume).toHaveBeenCalledExactlyOnceWith("viewer", "/c/me/dm-a")
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith(cold ? "/c/me/bots" : "/c/me")
  })

  it("does not erase another remembered DM when this target is denied", () => {
    mocks.verification.status = "denied"
    mocks.last = "dm-b"
    render(React.createElement(DmRoute, { dmId: "dm-a" }))
    expect(mocks.clear).not.toHaveBeenCalled()
  })

  it("keeps a consumed cold fallback through Strict Mode effect replay", () => {
    mocks.verification.status = "denied"
    mocks.cold = true
    render(React.createElement(React.StrictMode, null, React.createElement(DmRoute, { dmId: "dm-a" })))
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith("/c/me/bots")
    expect(mocks.consume).toHaveBeenCalledOnce()
    expect(mocks.purge).not.toHaveBeenCalled()
  })
})

describe("DM unknown viewport keeps the same responsive leading footprint", () => {
  it.each(["pending", "retryable-error"])("reserves mobile leading space before breakpoint detection in %s", status => {
    mocks.breakpoint = "unknown"
    mocks.verification.status = status
    const view = render(React.createElement(DmRoute, { dmId: "dm-a" }))
    const frame = status === "pending" ? screen.getByTestId("dm-pending") : screen.getByRole("button", { name: "Retry" })
    expect(frame).toHaveAttribute("data-back", "true")
    view.unmount()
  })
})

it.each([["blocked",403],["not_allowed",403],["not_found",404]] as const)("uses real HTTP metadata to distinguish %s with no current native identity",async(code,status)=>{
  mocks.realMetadata=true
  const registry=renderCommunityHook(()=>useOptionalCommunityDbRegistry()).result.current!
  let release!:(response:Response)=>void
  const fetch=vi.fn(()=>new Promise<Response>(resolve=>{release=resolve}))
  vi.stubGlobal("fetch",fetch)
  const metadata=renderCommunityHook(()=>useChannelMetadata(null,"dm-a"))
  const view=render(React.createElement(DmRoute,{dmId:"dm-a"}))
  try {
    await waitFor(()=>expect(fetch).toHaveBeenCalledOnce())
    expect(registry.collections.channels.has("dm-a")).toBe(false)
    expect(metadata.result.current.status).toBe("pending")
    const payload=CommunityReadErrorSchema.parse({contractVersion:BUSINESS_SCHEMA_VERSION,error:{code,message:code,retryable:false}})
    await act(async()=>{release(new Response(JSON.stringify(payload),{status,headers:{"content-type":"application/json",[COMMUNITY_CONTRACT_HEADER]:String(BUSINESS_SCHEMA_VERSION)}}))})
    await waitFor(()=>expect(metadata.result.current.status).toBe("denied"))
    expect(metadata.result.current).toMatchObject({denialCode:code,identityKnown:false,canRead:false,revoked:true})
    expect(metadata.result.current.error).toBeNull()
    expect(registry.collections.messages.size).toBe(0)
    if(code==="blocked") {
      expect(view.container.querySelector("main")).toHaveAttribute("data-channel-id","dm-a")
      expect(mocks.replace).not.toHaveBeenCalled()
      expect(mocks.clear).not.toHaveBeenCalled()
      expect(mocks.cancel).not.toHaveBeenCalled()
    } else {
      expect(view.container.querySelector("main")).toBeNull()
      expect(mocks.replace).toHaveBeenCalledExactlyOnceWith("/c/me")
      expect(mocks.clear).toHaveBeenCalledOnce()
    }
  } finally {view.unmount();metadata.unmount();await registry.queryClient.cancelQueries()}
})

it("keeps a single live skeleton subtree across cold DM verification into message loading", () => {
  const mountedGroups = new Set<HTMLElement>()
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (!(node instanceof HTMLElement)) continue
        if (node.matches("[data-skeleton-group]")) mountedGroups.add(node)
        for (const nested of node.querySelectorAll<HTMLElement>("[data-skeleton-group]")) mountedGroups.add(nested)
      }
    }
  })
  observer.observe(document.body, { childList: true, subtree: true })

  mocks.dmLoading = true
  const view = render(React.createElement(DmRoute, { dmId: "dm-cold" }))
  try {
    const initialFrame = screen.getByTestId("dm-pending")
    expect(view.container.querySelector("main")).toBeNull()

    mocks.verification.status = "readable"
    view.rerender(React.createElement(DmRoute, { dmId: "dm-cold" }))
    expect(screen.getByTestId("dm-pending")).toBe(initialFrame)
    expect(view.container.querySelectorAll("[data-skeleton-group]")).toHaveLength(1)

    mocks.dmLoading = false
    view.rerender(React.createElement(DmRoute, { dmId: "dm-cold" }))
    expect(screen.queryByTestId("dm-pending")).toBeNull()
    expect(view.container.querySelector("main")).toHaveAttribute("data-channel-id", "dm-cold")
    expect(mountedGroups.size).toBeLessThanOrEqual(1)
  } finally {
    observer.disconnect()
    view.unmount()
  }
})

it("forwards ?seq=N from targetHref into real DM metadata verification as anchorSeq=N", async () => {
  mocks.realMetadata = true
  const registry = renderCommunityHook(() => useOptionalCommunityDbRegistry()).result.current!
  const fetch = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) => new Promise<Response>(() => {}))
  vi.stubGlobal("fetch", fetch)
  const view = render(React.createElement(DmRoute, { dmId: "dm-seq", targetHref: "/c/me/dm-seq?seq=42" }))
  try {
    await waitFor(() => expect(fetch).toHaveBeenCalled())
    const urls = fetch.mock.calls.map(([input]) => String(input))
    expect(urls.some((url) => url.includes("/api/community/channels/dm-seq/messages") && url.includes("anchorSeq=42"))).toBe(true)
  } finally {
    view.unmount()
    await registry.queryClient.cancelQueries()
  }
})

it("renders DM sidechat with bot peer (warm + cold roster), hides Leave, enables rename, and shows neutral denied toast", async () => {
  threadSurfaceProps.last = null
  threadSurfaceProps.toast.mockClear()
  const registry = renderCommunityHook(() => useOptionalCommunityDbRegistry()).result.current!
  const now = "2026-12-25T02:00:00.000Z"
  const base = {
    serverId: null, categoryId: null, topic: "", position: 0, parentMessageId: null,
    messageCount: 1, archived: false, muted: false, lastMessageAt: now, createdAt: now, tags: [], pending: false,
  }
  await act(async () => {
    await registry.collections.profiles.utils.writeInsert({
      id: "bot-alli", name: "Alli", discriminator: "6011", avatar: "A", avatarVersion: 1,
      kind: "bot", ownerUserId: "viewer", presence: "online",
    })
    await registry.collections.channels.utils.writeInsert([
      { ...base, id: "dm-bot", name: null, type: "dm", parentChannelId: null, creatorId: "viewer" },
      { ...base, id: "th-sidechat", name: null, type: "thread", parentChannelId: "dm-bot", creatorId: "bot-alli" },
    ])
    await registry.collections.channelMemberships.utils.writeInsert({
      id: "th-sidechat:bot-alli:access", channelId: "th-sidechat", userId: "bot-alli", relation: "access", source: "explicit",
    })
  })
  mocks.verification.status = "readable"
  const view = render(React.createElement(DmRoute, { dmId: "th-sidechat" }))
  try {
    await waitFor(() => expect(screen.getByTestId("sidechat-surface")).toHaveAttribute("data-is-dm-sidechat", "true"))
    expect(threadSurfaceProps.last).toMatchObject({
      channelName: "", isDmSidechat: true, canRenameThread: true, canShowLeaveChannel: false,
      sidechatPeer: { userId: "bot-alli", name: "Alli", avatar: "A", presence: "online" },
    })
    mocks.verification.status = "denied"
    view.rerender(React.createElement(DmRoute, { dmId: "th-sidechat" }))
    await waitFor(() => expect(threadSurfaceProps.toast).toHaveBeenCalledWith("You no longer have access to this conversation."))
    expect(mocks.replace).toHaveBeenCalledWith("/c/me/dm-bot")
  } finally { view.unmount() }
})

it("restores live clone.purpose for legacy 100-char sidechats while preserving manual renames", async () => {
  threadSurfaceProps.last = null
  const registry = renderCommunityHook(() => useOptionalCommunityDbRegistry()).result.current!
  const now = "2026-12-29T12:00:00.000Z"
  const fullPurpose =
    "Fix clones owner DM thread 100-char title truncation BEFORE and AFTER screenshots across desktop and mobile"
  const truncatedName = fullPurpose.slice(0, 100)
  const base = {
    serverId: null, categoryId: null, topic: "", position: 0, parentMessageId: null,
    messageCount: 1, archived: false, muted: false, lastMessageAt: now, createdAt: now, tags: [], pending: false,
  }
  await act(async () => {
    await registry.collections.profiles.utils.writeInsert({
      id: "bot-evan", name: "Evan You", discriminator: "6524", avatar: "E", avatarVersion: 1,
      kind: "bot", ownerUserId: "viewer", presence: "online",
    })
    await registry.collections.channels.utils.writeInsert([
      { ...base, id: "dm-evan", name: null, type: "dm", parentChannelId: null, creatorId: "viewer" },
      {
        ...base, id: "th-legacy", name: truncatedName,
        type: "thread", parentChannelId: "dm-evan", creatorId: "bot-evan",
      },
      {
        ...base, id: "th-renamed", name: "Manual topic",
        type: "thread", parentChannelId: "dm-evan", creatorId: "bot-evan",
      },
      {
        ...base, id: "th-cold-peer", name: truncatedName,
        type: "thread", parentChannelId: "dm-evan", creatorId: "bot-evan",
      },
      {
        ...base, id: "th-peer-miss", name: truncatedName,
        type: "thread", parentChannelId: "dm-evan", creatorId: "bot-evan",
      },
    ])
    await registry.collections.channelMemberships.utils.writeInsert([
      {
        id: "th-legacy:bot-evan:access", channelId: "th-legacy",
        userId: "bot-evan", relation: "access", source: "explicit",
      },
      {
        id: "th-renamed:bot-evan:access", channelId: "th-renamed",
        userId: "bot-evan", relation: "access", source: "explicit",
      },
      {
        id: "th-peer-miss:bot-evan:access", channelId: "th-peer-miss",
        userId: "bot-evan", relation: "access", source: "explicit",
      },
    ])
    registry.runtime.ws.actions.applyBotRuntimeSnapshot([
      {
        botId: "bot-evan",
        machineId: "m1",
        online: true,
        state: "working",
        clones: [
          { id: "th-legacy", purpose: fullPurpose, status: "working", createdAt: now },
          { id: "th-renamed", purpose: fullPurpose, status: "working", createdAt: now },
          { id: "th-cold-peer", purpose: fullPurpose, status: "working", createdAt: now },
        ],
      },
      {
        botId: "bot-other",
        machineId: "m2",
        online: true,
        state: "working",
        clones: [
          { id: "th-peer-miss", purpose: fullPurpose, status: "working", createdAt: now },
        ],
      },
    ])
  })
  mocks.verification.status = "readable"

  const legacyView = render(React.createElement(DmRoute, { dmId: "th-legacy" }))
  try {
    await waitFor(() => expect(threadSurfaceProps.last?.channelName).toBe(fullPurpose))
  } finally { legacyView.unmount() }

  const renamedView = render(React.createElement(DmRoute, { dmId: "th-renamed" }))
  try {
    await waitFor(() => expect(threadSurfaceProps.last?.channelName).toBe("Manual topic"))
  } finally { renamedView.unmount() }

  // Known rosterPeerId looks up only byId.get(rosterPeerId) and never falls back to scanning other bots
  const valuesSpy = vi.spyOn(registry.runtime.ws.get().botRuntimeById, "values")
  const peerMissView = render(React.createElement(DmRoute, { dmId: "th-peer-miss" }))
  try {
    await waitFor(() => expect(threadSurfaceProps.last?.channelName).toBe(truncatedName))
    expect(valuesSpy).not.toHaveBeenCalled()
  } finally {
    valuesSpy.mockRestore()
    peerMissView.unmount()
  }

  // Cold deep-link where rosterPeerId isn't hydrated yet still resolves via botRuntimeById scan
  const coldPeerView = render(React.createElement(DmRoute, { dmId: "th-cold-peer" }))
  try {
    await waitFor(() => expect(threadSurfaceProps.last?.channelName).toBe(fullPurpose))
  } finally { coldPeerView.unmount() }
})

describe("DM sidechat & group DM thread mobile swipe-back and backdrop alignment", () => {
  async function renderSidechat(opts: {
    breakpoint: "mobile" | "desktop"
    returnHref: string | null
    goBackMobile?: ((parentPath?: string) => void) | null
  }) {
    threadSurfaceProps.last = null
    mocks.breakpoint = opts.breakpoint
    mocks.verification.status = "readable"
    mocks.goBackMobile = opts.goBackMobile ?? null
    const registry = renderCommunityHook(() => useOptionalCommunityDbRegistry()).result.current!
    const now = "2026-12-26T00:00:00.000Z"
    const base = {
      serverId: null, categoryId: null, topic: "", position: 0, parentMessageId: null,
      messageCount: 1, archived: false, muted: false, lastMessageAt: now, createdAt: now, tags: [], pending: false,
    }
    await act(async () => {
      await registry.collections.channels.utils.writeInsert([
        { ...base, id: "dm-bot", name: null, type: "dm", parentChannelId: null, creatorId: "viewer" },
        { ...base, id: "th-sidechat", name: "Task thread", type: "thread", parentChannelId: "dm-bot", creatorId: "viewer" },
      ])
    })
    const navReplace = vi.fn()
    const navPush = vi.fn()
    const navigation: CommunityNavigationController = {
      publishedHref: "/c/me/th-sidechat", pendingHref: null, navigationPending: false, mobileReturnHref: opts.returnHref,
      captureIntent: () => () => true, push: navPush, pushImmediate: vi.fn(), replace: navReplace,
      resolveAndPush: vi.fn(async () => true), cancelPendingNavigation: vi.fn(),
    }
    let registeredBack: MobilePageBack | null = null
    const registryBack = {
      register: (req: MobilePageBack) => {
        registeredBack = req
        return () => { if (registeredBack === req) registeredBack = null }
      },
    }
    const routeValue = {
      breakpoint: opts.breakpoint,
      frame: { ...normalizeCommunityHref("/c/me/th-sidechat"), revision: 1 },
      navigation,
      ownerDeleteRouteScope: undefined,
    }
    const view = render(React.createElement(
      CommunityRouteContext.Provider, { value: routeValue },
      React.createElement(MobilePageBackContext.Provider, { value: registryBack },
        React.createElement(DmRoute, { dmId: "th-sidechat" })),
    ))
    await waitFor(() => expect(screen.getByTestId("sidechat-surface")).toBeInTheDocument())
    return { view, navReplace, navPush, getRegisteredBack: () => registeredBack }
  }

  it.each([
    ["DM sidebar /c/me", "/c/me", false, "/c/me"],
    ["parent DM /c/me/dm-bot", "/c/me/dm-bot", true, "/c/me/dm-bot"],
    ["cold deep-link", null, true, "/c/me/dm-bot"],
  ] as const)("mobile back & backdrop (%s)", async (_label, returnHref, expectBackdrop, expectedBack) => {
    const goBackMobile = vi.fn()
    const { view, navPush, getRegisteredBack } = await renderSidechat({ breakpoint: "mobile", returnHref, goBackMobile })
    try {
      const backdrop = view.container.querySelector('main[data-channel-id="dm-bot"]')
      expect(Boolean(backdrop)).toBe(expectBackdrop)
      const wrong = expectedBack === "/c/me" ? "/c/me/dm-bot" : "/c/me"
      expect(getRegisteredBack()!(wrong)).toBe(false)
      let accepted = false
      act(() => { accepted = getRegisteredBack()!(expectedBack) })
      expect(accepted).toBe(true)
      act(() => (threadSurfaceProps.last?.onNavigateParent as () => void)())
      expect(goBackMobile).toHaveBeenCalledExactlyOnceWith(expectedBack)
      expect(navPush).not.toHaveBeenCalled()
    } finally {
      view.unmount()
    }
  })

  it("falls back to navigation.replace(resume:true) on mobile back when goBackMobile is absent", async () => {
    const { view, navReplace } = await renderSidechat({ breakpoint: "mobile", returnHref: "/c/me" })
    try {
      act(() => (threadSurfaceProps.last?.onNavigateParent as () => void)())
      expect(navReplace).toHaveBeenCalledExactlyOnceWith("/c/me", { resume: true })
    } finally {
      view.unmount()
    }
  })

  it("keeps desktop thread Back pushing structural parent DM even when mobileReturnHref is /c/me", async () => {
    const goBackMobile = vi.fn()
    const { view, navPush } = await renderSidechat({ breakpoint: "desktop", returnHref: "/c/me", goBackMobile })
    try {
      act(() => (threadSurfaceProps.last?.onNavigateParent as () => void)())
      expect(navPush).toHaveBeenCalledExactlyOnceWith("/c/me/dm-bot")
      expect(goBackMobile).not.toHaveBeenCalled()
    } finally {
      view.unmount()
    }
  })

  it("closes only the owning desktop slot tab on denied exit instead of calling closeActiveTab", async () => {
    const closeTab = vi.fn()
    const closeActiveTab = vi.fn()
    mocks.breakpoint = "desktop"
    mocks.verification = { status: "denied", identityKnown: false, retrying: false, retry: vi.fn(), denialCode: undefined }
    const view = render(React.createElement(
      DesktopTabsActionsContext.Provider, { value: { closeTab, closeActiveTab } as never },
      React.createElement(DesktopSlotContext.Provider, { value: JSON.stringify(["u1", "tab-deleted"]) },
        React.createElement(DmRoute, { dmId: "th-deleted" })),
    ))
    try {
      await waitFor(() => expect(closeTab).toHaveBeenCalledExactlyOnceWith("tab-deleted", { force: true }))
      expect(closeActiveTab).not.toHaveBeenCalled()
    } finally {
      view.unmount()
    }
  })
})
