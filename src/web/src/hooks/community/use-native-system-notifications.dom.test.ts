import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createElement, useLayoutEffect, type PropsWithChildren } from "react"
import { act, waitFor, renderHook as renderOwnedHook } from "@/test/react-dom-harness"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { renderCommunityHook as renderHook } from "@/test/community-owner-harness"
import {
  createDesktopSystemNotificationActivationController,
  useNativeSystemNotificationConversationDismissal,
  useNativeSystemNotifications,
} from "./use-native-system-notifications"
import type { DesktopSystemNotificationActivation } from "@/lib/community/notifications/system-notification-route"
import {
  createNativeSystemNotificationConversationDismissalQueue,
  createNativeSystemNotificationDismissalQueue,
} from "@/lib/community/notifications/native-system-notification-dismissal"
import { conversationEntryFixture, dmConversationEntryFixture, seedConversationEntry } from "@/test/conversation-entry-fixtures"
import { writeCommunityCollectionRows } from "@/lib/community-db/write"


const hookMocks = vi.hoisted(() => ({
  desktop: true,
  mobile: false,
  listen: vi.fn(),
  peek: vi.fn(),
  ack: vi.fn(async () => undefined),
  clearViewer: vi.fn(async () => undefined),
  dismiss: vi.fn(async () => undefined),
  dismissConversation: vi.fn(async (): Promise<void> => undefined),
  revalidate: vi.fn(),
  mobileListen: vi.fn(),
  mobileCheck: vi.fn(),
  mobileRequest: vi.fn(),
  mobileSnapshot: vi.fn(),
  mobilePost: vi.fn(),
  mobileAck: vi.fn(),
  mobileDelete: vi.fn(),
  mobilePeek: vi.fn(),
  mobileAckActivation: vi.fn(async () => undefined),
  mobileClearViewer: vi.fn(async () => undefined),
  mobileClearDirectReply: vi.fn(async () => undefined),
  mobilePostLiveActivityToken: vi.fn(async () => undefined),
  mobileDismiss: vi.fn(async () => undefined),
  mobileDismissConversation: vi.fn(async () => undefined),
  mobileRevalidate: vi.fn(),
  webClearViewer: vi.fn(async () => undefined),
  webDismissConversation: vi.fn(async () => undefined),
  webListen: vi.fn(),
  lifecycleHandlers: null as { resumed: () => void; suspended: () => void } | null,
  lifecycleUnlisten: vi.fn(),
  reportClientError: vi.fn(() => true),
}))
vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return {
    ...actual,
    isDesktop: () => hookMocks.desktop,
    isMobile: () => hookMocks.mobile,
  }
})
vi.mock("@/lib/community/notifications/desktop-system-notification", async () => {
  const actual = await vi.importActual<typeof import("@/lib/community/notifications/desktop-system-notification")>(
    "@/lib/community/notifications/desktop-system-notification",
  )
  return {
    ...actual,
    listenDesktopSystemNotificationActivations: hookMocks.listen,
    peekDesktopSystemNotificationActivation: hookMocks.peek,
    ackDesktopSystemNotificationActivation: hookMocks.ack,
    clearDesktopSystemNotificationsForViewer: hookMocks.clearViewer,
    dismissDesktopSystemNotification: hookMocks.dismiss,
    dismissDesktopSystemNotificationConversation: hookMocks.dismissConversation,
  }
})
vi.mock("@/lib/community/notifications/system-notification-route", async () => {
  const actual = await vi.importActual<typeof import("@/lib/community/notifications/system-notification-route")>(
    "@/lib/community/notifications/system-notification-route",
  )
  return { ...actual, revalidateDesktopSystemNotificationTarget: hookMocks.revalidate }
})
vi.mock("@/lib/community/notifications/mobile-system-notification", async () => {
  const actual = await vi.importActual<typeof import("@/lib/community/notifications/mobile-system-notification")>(
    "@/lib/community/notifications/mobile-system-notification",
  )
  return {
    ...actual,
    listenMobileSystemNotificationSignals: hookMocks.mobileListen,
    checkMobileSystemNotificationPermission: hookMocks.mobileCheck,
    requestMobileSystemNotificationPermission: hookMocks.mobileRequest,
    snapshotMobileSystemNotificationRegistration: hookMocks.mobileSnapshot,
    postMobileSystemNotificationRegistration: hookMocks.mobilePost,
    postMobileLiveActivityToken: hookMocks.mobilePostLiveActivityToken,
    acknowledgeMobileSystemNotificationRegistration: hookMocks.mobileAck,
    deleteMobileSystemNotificationRegistration: hookMocks.mobileDelete,
    peekMobileSystemNotificationActivation: hookMocks.mobilePeek,
    ackMobileSystemNotificationActivation: hookMocks.mobileAckActivation,
    clearMobileDirectReplyToken: hookMocks.mobileClearDirectReply,
    clearMobileSystemNotificationsForViewer: hookMocks.mobileClearViewer,
    dismissMobileSystemNotification: hookMocks.mobileDismiss,
    dismissMobileSystemNotificationConversation: hookMocks.mobileDismissConversation,
    revalidateMobileSystemNotificationActivation: hookMocks.mobileRevalidate,
  }
})
vi.mock("@/lib/community/notifications/web-system-notification", async () => {
  const actual = await vi.importActual<typeof import("@/lib/community/notifications/web-system-notification")>(
    "@/lib/community/notifications/web-system-notification",
  )
  return {
    ...actual,
    clearWebSystemNotificationsForViewer: hookMocks.webClearViewer,
    dismissWebSystemNotificationConversation: hookMocks.webDismissConversation,
    listenWebSystemNotificationActivations: hookMocks.webListen,
  }
})
vi.mock("@/lib/native-window-lifecycle", () => ({
  listenNativeWindowLifecycle: (handlers: { resumed: () => void; suspended: () => void }) => {
    hookMocks.lifecycleHandlers = handlers
    return hookMocks.lifecycleUnlisten
  },
}))
vi.mock("@/lib/client-errors", async () => {
  const actual = await vi.importActual<typeof import("@/lib/client-errors")>("@/lib/client-errors")
  return {
    ...actual,
    reportClientError: hookMocks.reportClientError,
  }
})

import {
  advanceCommunityCommittedFrame,
  normalizeCommunityHref,
} from "@/lib/community/navigation/community-route"
import {
  armPushActivationLock,
  isDocumentCleanForAutoUpdate,
  registerAutoReloadCleanlinessProbe,
} from "@/lib/service-worker/auto-reload-guard"
import { CommunityRouteContext, type NativeNotificationConversationConsumer } from "@/components/community/shell/community-route-context"
import type { CommunityNavigationController } from "@/components/community/shell/use-community-navigation-controller"
const activation: DesktopSystemNotificationActivation = {
  notificationId: "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
  viewerUserId: "viewer",
  target: { kind: "server", serverId: "server_1", channelId: "channel_1", messageId: "message_1", seq: 4 },
}
const target = { kind: "server" as const, serverId: "server_1", channelId: "channel_1" }
const consumer = { current: null as NativeNotificationConversationConsumer | null }
let intentRevision = 0
let route: {
  frame: ReturnType<typeof normalizeCommunityHref> & { revision: number }
  navigation: CommunityNavigationController
  breakpoint: "desktop"
  notificationConsumer: typeof consumer
  ownerDeleteRouteScope: undefined
}
function setRoute(href: string, pending = false) {
  route = {
    breakpoint: "desktop",
    notificationConsumer: consumer,
    ownerDeleteRouteScope: undefined,
    frame: { ...normalizeCommunityHref(href), revision: intentRevision },
    navigation: {
      publishedHref: href,
      navigationPending: pending,
      pendingHref: pending ? href : null,
      captureIntent: () => {
        const revision = intentRevision
        return () => revision === intentRevision
      },
      push: vi.fn(),
      pushImmediate: vi.fn(() => {
        intentRevision++
      }),
      replace: vi.fn(),
      resolveAndPush: vi.fn(),
      cancelPendingNavigation: vi.fn(),
    },
  }
}
const wrapper = ({children}:PropsWithChildren) => createElement(CommunityRouteContext,{value:route},children)
function useNotifications() { return useNativeSystemNotifications("viewer", route.frame, route.navigation, consumer) }
function presentation(identity:unknown) {
  return (window as Window & {alookNativeNotificationPresentationV1?:(value:unknown)=>boolean}).alookNativeNotificationPresentationV1?.(identity)
}

type QueryOwner = Awaited<ReturnType<typeof createCommunityQueryOwner>>

function makeOwnedWrapper(
  owner: QueryOwner,
  opts?: { userId?: string; withRoute?: boolean },
) {
  const withRoute = opts?.withRoute ?? true
  return function OwnedWrapper({ children }: PropsWithChildren) {
    return createElement(
      CommunityTestProvider,
      {
        client: owner.client,
        registry: owner.registry,
        ...(opts?.userId ? { userId: opts.userId } : {}),
        retainOwner: true,
      },
      withRoute ? createElement(wrapper, null, children) : children,
    )
  }
}

function makeSessionDismissalQueue() {
  return createNativeSystemNotificationDismissalQueue({
    getItem: (key) => window.sessionStorage.getItem(key),
    setItem: (key, value) => window.sessionStorage.setItem(key, value),
    removeItem: (key) => window.sessionStorage.removeItem(key),
    now: () => Date.now(),
  })
}

function makeWebActivation(overrides: {
  notificationId: string
  viewerUserId: string
  targetId: string
  messageId: string
  href: string
  pathname: string
  serverId?: string
  seq?: number
}) {
  return { version: 1 as const, ...overrides }
}

function setupMobilePlatform(opts?: {
  granted?: boolean
  snapshot?: Record<string, unknown>
}) {
  hookMocks.desktop = false
  hookMocks.mobile = true
  if (opts?.granted) {
    hookMocks.mobileListen.mockResolvedValue(vi.fn())
    hookMocks.mobileCheck.mockResolvedValue("granted")
    hookMocks.mobileSnapshot.mockResolvedValue(
      opts.snapshot ?? {
        installationId: "11111111-1111-4111-8111-111111111111",
        platform: "android",
        providerEnvironment: "production",
        providerToken: "0123456789abcdef",
      },
    )
    hookMocks.mobilePost.mockResolvedValue(undefined)
    hookMocks.mobileAck.mockResolvedValue(undefined)
    hookMocks.mobilePeek.mockReset()
    hookMocks.mobilePeek.mockResolvedValueOnce(null)
  }
}

async function withNoUncaughtErrors(fn: () => Promise<void>) {
  const uncaughtErrors: unknown[] = []
  const unhandledRejections: unknown[] = []
  const onWindowError = (event: ErrorEvent) => {
    event.preventDefault()
    uncaughtErrors.push(event.error)
  }
  const onUnhandledRejection = (reason: unknown) => {
    unhandledRejections.push(reason)
  }
  window.addEventListener("error", onWindowError)
  process.on("unhandledRejection", onUnhandledRejection)
  try {
    await fn()
    expect(uncaughtErrors).toEqual([])
    expect(unhandledRejections).toEqual([])
  } finally {
    window.removeEventListener("error", onWindowError)
    process.off("unhandledRejection", onUnhandledRejection)
  }
}
beforeEach(()=>{
  vi.resetAllMocks()
  hookMocks.desktop=true;hookMocks.mobile=false;consumer.current=null;intentRevision=0
  setRoute("/c/channels/server_1/channel_1")
  hookMocks.listen.mockResolvedValue(vi.fn());hookMocks.peek.mockResolvedValue(null)
  hookMocks.ack.mockResolvedValue(undefined);hookMocks.clearViewer.mockResolvedValue(undefined)
  hookMocks.dismiss.mockResolvedValue(undefined);hookMocks.dismissConversation.mockResolvedValue(undefined)
  hookMocks.mobileListen.mockResolvedValue(vi.fn());hookMocks.mobilePeek.mockResolvedValue(null)
  hookMocks.mobileAckActivation.mockResolvedValue(undefined);hookMocks.mobileClearViewer.mockResolvedValue(undefined)
  hookMocks.mobileCheck.mockResolvedValue("denied");hookMocks.mobileDismiss.mockResolvedValue(undefined)
  hookMocks.mobileDismissConversation.mockResolvedValue(undefined)
  hookMocks.webClearViewer.mockResolvedValue(undefined)
  hookMocks.webDismissConversation.mockResolvedValue(undefined)
  hookMocks.webListen.mockReturnValue(vi.fn())
  vi.spyOn(document,"visibilityState","get").mockReturnValue("visible")
})
afterEach(()=>{window.localStorage.clear();window.sessionStorage.clear();vi.useRealTimers();vi.restoreAllMocks();vi.unstubAllGlobals();vi.unstubAllEnvs()})
describe("notification activation",()=>{
  it.each(["web", "desktop", "mobile"] as const)("pauses cached %s effects until this document confirms the account", async platform => {
    hookMocks.desktop = platform === "desktop"
    hookMocks.mobile = platform === "mobile"
    const owner = await createCommunityQueryOwner()
    let viewer: string | undefined
    owner.registry.bindAuthentication(() => viewer, async () => {})
    const wrapped = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider,
      { client: owner.client, registry: owner.registry, retainOwner: true }, createElement(wrapper, null, children))
    const rendered = renderOwnedHook(() => {
      useNotifications()
      useNativeSystemNotificationConversationDismissal("viewer", target, true)
    }, { wrapper: wrapped })
    expect(presentation({ viewerUserId: "viewer", targetId: "channel_1" })).toBeUndefined()
    for (const call of [hookMocks.listen, hookMocks.peek, hookMocks.mobileListen, hookMocks.mobileCheck, hookMocks.mobilePeek, hookMocks.dismissConversation, hookMocks.mobileDismissConversation]) expect(call).not.toHaveBeenCalled()
    act(() => { viewer = "viewer"; owner.registry.confirmAuthentication() })
    await waitFor(() => expect(presentation({ viewerUserId: "viewer", targetId: "channel_1" })).toBe(true))
    if (platform === "desktop") await waitFor(() => expect(hookMocks.peek).toHaveBeenCalledOnce())
    if (platform === "mobile") await waitFor(() => expect(hookMocks.mobilePeek).toHaveBeenCalledOnce())
    rendered.unmount()
  })
  it("retains the same confirmed native owner during a later network failure", async () => {
    const owner = await createCommunityQueryOwner()
    let viewer: string | undefined = "viewer"
    owner.registry.bindAuthentication(() => viewer, async () => {})
    owner.registry.confirmAuthentication()
    let wake!: () => void
    hookMocks.listen.mockImplementation(async callback => { wake = callback; return () => undefined })
    const wrapped = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider,
      { client: owner.client, registry: owner.registry, retainOwner: true }, children)
    const rendered = renderOwnedHook(useNotifications, { wrapper: wrapped })
    await waitFor(() => expect(hookMocks.peek).toHaveBeenCalledOnce())
    act(() => { viewer = undefined; wake() })
    await waitFor(() => expect(hookMocks.peek).toHaveBeenCalledTimes(2))
    expect(hookMocks.listen).toHaveBeenCalledOnce()
    rendered.unmount()
  })
  it.each([null, "other"])("rejects delayed native activation after the SDK reports %s", async nextViewer => {
    const owner = await createCommunityQueryOwner()
    let viewer: string | null = "viewer"
    owner.registry.bindAuthentication(() => viewer, async () => {})
    owner.registry.confirmAuthentication()
    let release!: (value: DesktopSystemNotificationActivation) => void
    hookMocks.peek.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
    const wrapped = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider,
      { client: owner.client, registry: owner.registry, retainOwner: true }, children)
    const rendered = renderOwnedHook(useNotifications, { wrapper: wrapped })
    await waitFor(() => expect(hookMocks.peek).toHaveBeenCalledOnce())
    await act(async () => { viewer = nextViewer; release(activation) })
    expect(route.navigation.pushImmediate).not.toHaveBeenCalled()
    expect(window.sessionStorage.length).toBe(0)
    expect(hookMocks.dismiss).not.toHaveBeenCalled()
    expect(hookMocks.ack).not.toHaveBeenCalled()
    expect(presentation({ viewerUserId: "viewer", targetId: "channel_1" })).toBe(false)
    rendered.unmount()
  })
  it("queues and navigates immediately without starting a HTTP precheck and acknowledges after navigation",async()=>{
    const fetch=vi.fn(()=>new Promise<Response>(()=>undefined));vi.stubGlobal("fetch",fetch)
    const calls:string[]=[]
    const controller=createDesktopSystemNotificationActivationController({
      listen:async()=>()=>undefined,peek:async()=>activation,
      ack:async(id)=>{calls.push(`ack:${id}`)},
      expectedViewerUserId:"viewer",
      queueDismiss:()=>calls.push("queue"),navigate:(href)=>calls.push(href),
    })
    await controller.connect()
    expect(calls).toEqual(["queue","/c/channels/server_1/channel_1?seq=4",`ack:${activation.notificationId}`])
    expect(fetch).not.toHaveBeenCalled()
    controller.dispose()
  })
  it("discards and acknowledges cross-account desktop activations without navigating", async () => {
    setRoute("/c/me/friends")
    hookMocks.peek
      .mockResolvedValueOnce({ ...activation, viewerUserId: "other_viewer" })
      .mockResolvedValueOnce(null)
    const rendered = renderHook(useNotifications, { wrapper })
    await waitFor(() => expect(hookMocks.ack).toHaveBeenCalledExactlyOnceWith(activation.notificationId))
    expect(route.navigation.pushImmediate).not.toHaveBeenCalled()
    expect(hookMocks.dismiss).not.toHaveBeenCalled()
    rendered.unmount()
  })
  it("coalesces signals and retires a delayed peek",async()=>{
    let wake!:()=>void;let release!:(value:DesktopSystemNotificationActivation|null)=>void
    const pending=new Promise<DesktopSystemNotificationActivation|null>(resolve=>{release=resolve})
    const peek=vi.fn().mockReturnValueOnce(pending).mockResolvedValueOnce(null)
    const navigate=vi.fn()
    const controller=createDesktopSystemNotificationActivationController({listen:async cb=>{wake=cb;return()=>undefined},peek,queueDismiss:vi.fn(),navigate})
    const connection=controller.connect();await waitFor(()=>expect(peek).toHaveBeenCalledOnce())
    wake();release(activation);await connection
    expect(peek).toHaveBeenCalledTimes(2);expect(navigate).toHaveBeenCalledOnce()
    controller.dispose();wake();expect(peek).toHaveBeenCalledTimes(2)
  })
  it("uses the actual route commit to consume the clicked ID",async()=>{
    setRoute("/c/me/friends")
    hookMocks.peek.mockResolvedValueOnce(activation).mockResolvedValueOnce(null)
    const rendered=renderHook(useNotifications,{wrapper})
    await waitFor(()=>expect(route.navigation.pushImmediate).toHaveBeenCalledWith("/c/channels/server_1/channel_1?seq=4"))
    await waitFor(()=>expect(hookMocks.ack).toHaveBeenCalledExactlyOnceWith(activation.notificationId))
    expect(hookMocks.dismiss).not.toHaveBeenCalled()
    setRoute("/c/me/friends",true);rendered.rerender()
    expect(hookMocks.dismiss).not.toHaveBeenCalled()
    setRoute("/c/channels/server_1/channel_1");rendered.rerender()
    await waitFor(()=>expect(hookMocks.dismiss).toHaveBeenCalledExactlyOnceWith(activation.notificationId))
    await waitFor(()=>expect(Object.keys(window.sessionStorage).filter((k) => k !== "alook:analytics-anon-id")).toEqual([]));rendered.unmount()
  })
  it("queues a mobile activation before navigating and dismisses only its committed target", async () => {
    hookMocks.desktop = false
    hookMocks.mobile = true
    setRoute("/c/me/friends")
    const clicked = { notificationId: activation.notificationId, messageId: "message_1", targetId: "channel_1", viewerUserId: "viewer" }
    hookMocks.mobilePeek.mockResolvedValueOnce(clicked).mockResolvedValueOnce(null)
    const fetch = vi.fn(() => new Promise<Response>(() => undefined))
    vi.stubGlobal("fetch", fetch)
    const queue = makeSessionDismissalQueue()
    let queuedAtNavigation: string | null = null
    vi.mocked(route.navigation.pushImmediate).mockImplementation((href) => {
      queuedAtNavigation = queue.peek("mobile", "viewer", href)
      intentRevision++
    })
    const rendered = renderHook(useNotifications, { wrapper })
    await waitFor(() => expect(route.navigation.pushImmediate).toHaveBeenCalledExactlyOnceWith("/c/messages/message_1"))
    await waitFor(() => expect(hookMocks.mobileAckActivation).toHaveBeenCalledExactlyOnceWith(clicked.notificationId))
    expect(queuedAtNavigation).toBe(clicked.notificationId)
    expect(queue.peek("mobile", "viewer", "/c/messages/message_1")).toBe(clicked.notificationId)
    expect(hookMocks.mobileRevalidate).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
    expect(hookMocks.mobileDismiss).not.toHaveBeenCalled()
    setRoute("/c/messages/message_1", true)
    rendered.rerender()
    expect(hookMocks.mobileDismiss).not.toHaveBeenCalled()
    setRoute("/c/messages/other_message")
    rendered.rerender()
    expect(hookMocks.mobileDismiss).not.toHaveBeenCalled()
    expect(queue.peek("mobile", "viewer", "/c/messages/message_1")).toBe(clicked.notificationId)
    setRoute("/c/messages/message_1")
    rendered.rerender()
    await waitFor(() => expect(hookMocks.mobileDismiss).toHaveBeenCalledExactlyOnceWith(clicked.notificationId))
    await waitFor(() => expect(Object.keys(window.sessionStorage).filter((k) => k !== "alook:analytics-anon-id")).toEqual([]))
    rendered.unmount()
  })
  it("discards a delayed mobile activation after the hook retires", async () => {
    hookMocks.desktop = false
    hookMocks.mobile = true
    setRoute("/c/me/friends")
    const clicked = { notificationId: activation.notificationId, messageId: "message_1", targetId: "channel_1", viewerUserId: "viewer" }
    let release!: (value: typeof clicked) => void
    hookMocks.mobilePeek.mockReturnValueOnce(new Promise<typeof clicked>(resolve => { release = resolve }))
    const rendered = renderHook(useNotifications, { wrapper })
    await waitFor(() => expect(hookMocks.mobilePeek).toHaveBeenCalledOnce())
    rendered.unmount()
    await act(async () => { release(clicked) })
    expect(route.navigation.pushImmediate).not.toHaveBeenCalled()
    expect(window.sessionStorage.length).toBe(0)
    expect(hookMocks.mobileDismiss).not.toHaveBeenCalled()
    expect(hookMocks.mobileAckActivation).not.toHaveBeenCalled()
  })
  it.each(["dm", "channel"] as const)("navigates a cached mobile %s directly and clears only after route commit", async kind => {
    hookMocks.desktop = false
    hookMocks.mobile = true
    setRoute("/c/me/friends")
    const owner = await createCommunityQueryOwner()
    await seedConversationEntry(owner.client, kind === "dm" ? dmConversationEntryFixture() : conversationEntryFixture())
    const clicked = { notificationId: activation.notificationId, messageId: "m1", targetId: "c1", viewerUserId: "viewer" }
    hookMocks.mobilePeek.mockResolvedValueOnce(clicked).mockResolvedValueOnce(null)
    const wrapped = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider,
      { client: owner.client, registry: owner.registry, retainOwner: true }, createElement(wrapper, null, children))
    const rendered = renderOwnedHook(useNotifications, { wrapper: wrapped })
    const href = kind === "dm" ? "/c/me/c1" : "/c/channels/s1/c1"
    await waitFor(() => expect(route.navigation.pushImmediate).toHaveBeenCalledExactlyOnceWith(href))
    expect(hookMocks.mobileRevalidate).not.toHaveBeenCalled()
    expect(hookMocks.mobileDismiss).not.toHaveBeenCalled()
    setRoute(href)
    rendered.rerender()
    await waitFor(() => expect(hookMocks.mobileDismiss).toHaveBeenCalledExactlyOnceWith(clicked.notificationId))
    rendered.unmount()
  })
  it.each(["dm with server", "server without server"] as const)("resolves a cached %s through the ordinary message page", async combination => {
    hookMocks.desktop = false
    hookMocks.mobile = true
    setRoute("/c/me/friends")
    const owner = await createCommunityQueryOwner()
    await seedConversationEntry(owner.client, combination === "dm with server" ? dmConversationEntryFixture() : conversationEntryFixture())
    const channel = owner.registry.collections.channels.get("c1")!
    await writeCommunityCollectionRows(owner.registry, "channels", [{ ...channel, serverId: combination === "dm with server" ? "s1" : null }], row => row.id)
    const clicked = { notificationId: activation.notificationId, messageId: "m1", targetId: "c1", viewerUserId: "viewer" }
    hookMocks.mobilePeek.mockResolvedValueOnce(clicked).mockResolvedValueOnce(null)
    const fetch = vi.fn(() => new Promise<Response>(() => undefined))
    vi.stubGlobal("fetch", fetch)
    const wrapped = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider,
      { client: owner.client, registry: owner.registry, retainOwner: true }, createElement(wrapper, null, children))
    const rendered = renderOwnedHook(useNotifications, { wrapper: wrapped })
    await waitFor(() => expect(route.navigation.pushImmediate).toHaveBeenCalledExactlyOnceWith("/c/messages/m1"))
    expect(fetch).not.toHaveBeenCalled()
    expect(hookMocks.mobileRevalidate).not.toHaveBeenCalled()
    expect(hookMocks.mobileDismiss).not.toHaveBeenCalled()
    setRoute("/c/messages/m1")
    rendered.rerender()
    await waitFor(() => expect(hookMocks.mobileDismiss).toHaveBeenCalledExactlyOnceWith(clicked.notificationId))
    rendered.unmount()
  })
})
describe("current native conversation",()=>{
  it.each(["desktop", "mobile", "web"])("can dismiss a confirmed Inbox conversation from %s without navigating", async platform => {
    hookMocks.desktop = platform === "desktop"
    hookMocks.mobile = platform === "mobile"
    setRoute("/c/me")
    const rendered = renderHook(() => useNotifications(), { wrapper })
    act(() => {
      rendered.result.current("another_viewer", target)
      rendered.result.current("viewer", target)
    })
    if (platform === "desktop") await waitFor(() => expect(hookMocks.dismissConversation).toHaveBeenCalledExactlyOnceWith("viewer", target))
    else expect(hookMocks.dismissConversation).not.toHaveBeenCalled()
    if (platform === "mobile") await waitFor(() => expect(hookMocks.mobileDismissConversation).toHaveBeenCalledExactlyOnceWith("viewer", target.channelId))
    else expect(hookMocks.mobileDismissConversation).not.toHaveBeenCalled()
    if (platform === "web") {
      await waitFor(() =>
        expect(hookMocks.webDismissConversation).toHaveBeenCalledExactlyOnceWith(
          "viewer",
          target.channelId,
        ),
      )
    } else {
      expect(hookMocks.webDismissConversation).not.toHaveBeenCalled()
    }
    await waitFor(() => expect(window.localStorage.length).toBe(0))
    expect(route.navigation.pushImmediate).not.toHaveBeenCalled()
    rendered.unmount()
  })
  function useCurrent(ready=true) {useNotifications();useNativeSystemNotificationConversationDismissal("viewer",target,ready)}
  it("consumes an arrival after the initial ready dismissal has finished",async()=>{
    let wake!:()=>void;hookMocks.listen.mockImplementation(async cb=>{wake=cb;return()=>undefined})
    const rendered=renderHook(()=>useCurrent(),{wrapper})
    await waitFor(()=>expect(hookMocks.dismissConversation).toHaveBeenCalledOnce())
    await waitFor(()=>expect(window.localStorage.length).toBe(0))
    act(()=>wake());await waitFor(()=>expect(hookMocks.dismissConversation).toHaveBeenCalledTimes(2))
    rendered.unmount()
  })
  it("retains and drains a newer demand received during cleanup",async()=>{
    let wake!:()=>void;let done!:()=>void
    hookMocks.listen.mockImplementation(async cb=>{wake=cb;return()=>undefined})
    hookMocks.dismissConversation.mockImplementationOnce(()=>new Promise<void>(resolve=>{done=resolve}))
    const rendered=renderHook(()=>useCurrent(),{wrapper})
    await waitFor(()=>expect(hookMocks.dismissConversation).toHaveBeenCalledOnce())
    act(()=>wake());expect(hookMocks.dismissConversation).toHaveBeenCalledOnce()
    await act(async()=>done())
    await waitFor(()=>expect(hookMocks.dismissConversation).toHaveBeenCalledTimes(2))
    await waitFor(()=>expect(window.localStorage.length).toBe(0));rendered.unmount()
  })
  it("keeps a failed revision until a new wake and has no retry timer",async()=>{
    vi.stubEnv("NODE_ENV", "development");vi.stubEnv("NEXT_PUBLIC_ALOOK_NOTIFICATION_DIAGNOSTICS", "208")
    const log=vi.spyOn(console,"info").mockImplementation(()=>undefined)
    let wake!:()=>void;hookMocks.listen.mockImplementation(async cb=>{wake=cb;return()=>undefined})
    hookMocks.dismissConversation.mockRejectedValueOnce(new Error("native unavailable"))
    const rendered=renderHook(()=>useCurrent(),{wrapper})
    await waitFor(()=>expect(hookMocks.dismissConversation).toHaveBeenCalledOnce())
    await act(async()=>{await Promise.resolve()});expect(window.localStorage.length).toBe(1)
    const events=()=>log.mock.calls.map(([,raw])=>JSON.parse(raw as string))
    const retained=events().find(event=>event.stage==="queue.retained")
    expect(retained.data).toMatchObject({viewerUserId:"viewer",target,sourceRetired:false})
    const pending=JSON.parse(window.localStorage.getItem("alook:native-system-notification:conversation-dismissals")!)
    expect(retained.data.revision).toBe(pending[0].revision)
    expect(events().find(event=>event.stage==="ready.matches").data).toMatchObject({matches:true,intentCurrent:true,navigationPending:false,visibility:"visible"})
    act(()=>wake());await waitFor(()=>expect(hookMocks.dismissConversation).toHaveBeenCalledTimes(2))
    await waitFor(()=>expect(window.localStorage.length).toBe(0))
    expect(events().filter(event=>event.stage==="queue.complete")).toHaveLength(1)
    expect(events().find(event=>event.stage==="queue.complete").data.completed).toBe(true)
    rendered.unmount()
  })
  it("authorizes presentation synchronously without queue or native side effects",async()=>{
    const rendered=renderHook(()=>useCurrent(),{wrapper})
    await waitFor(()=>expect(window.localStorage.length).toBe(0))
    const calls=hookMocks.dismissConversation.mock.calls.length
    expect(presentation({viewerUserId:"viewer",targetId:"channel_1"})).toBe(true)
    expect(presentation({viewerUserId:"other",targetId:"channel_1"})).toBe(false)
    expect(presentation({viewerUserId:"viewer",targetId:"channel_2"})).toBe(false)
    expect(presentation({viewerUserId:"viewer",targetId:"channel_1",extra:true})).toBe(false)
    expect(hookMocks.dismissConversation).toHaveBeenCalledTimes(calls)
    expect(window.localStorage.length).toBe(0)
    intentRevision++
    expect(presentation({viewerUserId:"viewer",targetId:"channel_1"})).toBe(false)
    rendered.unmount();expect(presentation({viewerUserId:"viewer",targetId:"channel_1"})).toBeUndefined()
  })
  it("rejects presentation after readiness retires and before passive consumer cleanup", async () => {
    vi.stubEnv("NODE_ENV", "development")
    vi.stubEnv("NEXT_PUBLIC_ALOOK_NOTIFICATION_DIAGNOSTICS", "208")
    const log = vi.spyOn(console, "info").mockImplementation(() => undefined)
    const identity = { viewerUserId: "viewer", targetId: "channel_1" }
    const probes: { consumerPresent: boolean; authorized: boolean | undefined }[] = []
    const nativeCalls = () => ({
      peek: hookMocks.peek.mock.calls.length,
      dismiss: hookMocks.dismiss.mock.calls.length,
      conversation: hookMocks.dismissConversation.mock.calls.length,
    })
    const rendered = renderHook(({ ready }) => {
      useCurrent(ready)
      useLayoutEffect(() => {
        if (!ready) {
          probes.push({
            consumerPresent: consumer.current !== null,
            authorized: presentation(identity),
          })
        }
      }, [ready])
    }, { wrapper, initialProps: { ready: true } })
    await waitFor(() => expect(hookMocks.dismissConversation).toHaveBeenCalledOnce())
    await waitFor(() => expect(window.localStorage.length).toBe(0))
    expect(presentation(identity)).toBe(true)
    const before = nativeCalls()

    rendered.rerender({ ready: false })

    expect(probes).toEqual([{ consumerPresent: true, authorized: false }])
    const retired = log.mock.calls
      .filter(([prefix]) => prefix === "ALOOK208")
      .map(([, raw]) => JSON.parse(raw as string))
      .filter((event) => event.stage === "ready.retired")
    expect(retired).toHaveLength(1)
    expect(retired[0].data).toEqual({ viewerUserId: "viewer", dismissalTarget: target })
    expect(nativeCalls()).toEqual(before)
    expect(window.localStorage.length).toBe(0)
    expect(consumer.current).toBeNull()
    expect(presentation(identity)).toBe(false)
    rendered.unmount()
    expect(presentation(identity)).toBeUndefined()
  })
  it.each(["not ready","hidden","pending elsewhere","parent split"])("does not consume %s",async state=>{
    vi.stubEnv("NODE_ENV", "development");vi.stubEnv("NEXT_PUBLIC_ALOOK_NOTIFICATION_DIAGNOSTICS", "208")
    vi.spyOn(console,"info").mockImplementation(()=>undefined)
    if(state==="hidden") vi.spyOn(document,"visibilityState","get").mockReturnValue("hidden")
    if(state==="pending elsewhere") setRoute("/c/channels/server_1/channel_1",true)
    if(state==="parent split") setRoute("/c/channels/server_1/channel_2")
    const rendered=renderHook(()=>useCurrent(state!=="not ready"),{wrapper})
    expect(presentation({viewerUserId:"viewer",targetId:"channel_1"})).toBe(false)
    expect(hookMocks.dismissConversation).not.toHaveBeenCalled();rendered.unmount()
  })
  it("consumes a ready mobile DM with the same single signal listener",async()=>{
    hookMocks.desktop=false;hookMocks.mobile=true;setRoute("/c/me/dm_1")
    let wake!:()=>void;hookMocks.mobileListen.mockImplementation(async cb=>{wake=cb;return()=>undefined})
    const rendered=renderHook(()=>{useNotifications();useNativeSystemNotificationConversationDismissal("viewer",{kind:"dm",channelId:"dm_1"},true)},{wrapper})
    await waitFor(()=>expect(hookMocks.mobileDismissConversation).toHaveBeenCalledExactlyOnceWith("viewer","dm_1"))
    await waitFor(()=>expect(window.localStorage.length).toBe(0))
    act(()=>wake());await waitFor(()=>expect(hookMocks.mobileDismissConversation).toHaveBeenCalledTimes(2))
    expect(hookMocks.mobileListen).toHaveBeenCalledOnce();rendered.unmount()
  })
  it("retries Native registration at one second and cancels later retry IO on retirement", async () => {
    vi.useFakeTimers()
    hookMocks.desktop = false
    hookMocks.mobile = true
    const stop = vi.fn()
    hookMocks.mobileListen.mockResolvedValue(stop)
    hookMocks.mobileCheck.mockRejectedValue(new Error("offline"))
    hookMocks.mobilePeek.mockResolvedValue(null)
    const owner = await createCommunityQueryOwner("viewer_1")
    const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "viewer_1", retainOwner: true }, children)
    const rendered = renderOwnedHook(() => useNativeSystemNotifications("viewer_1", route.frame, route.navigation, consumer), { wrapper })
    const key = ["community", "native-notifications", "viewer_1", "mobile", "permission"]
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(hookMocks.mobileCheck).toHaveBeenCalledOnce()
    expect(owner.client.getQueryState(key)).toMatchObject({ fetchStatus: "fetching", fetchFailureCount: 1 })
    await act(async () => { await vi.advanceTimersByTimeAsync(999) })
    expect(hookMocks.mobileCheck).toHaveBeenCalledOnce()
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(hookMocks.mobileCheck).toHaveBeenCalledTimes(2)
    expect(owner.client.getQueryState(key)).toMatchObject({ fetchStatus: "fetching", fetchFailureCount: 2 })
    rendered.unmount()
    expect(owner.client.getQueryState(key)?.fetchStatus).toBe("idle")
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    expect(hookMocks.mobileCheck).toHaveBeenCalledTimes(2)
    expect(stop).toHaveBeenCalledOnce()
  })

  it("retries transient mobile signal listener failures with backoff and cleans up on unmount", async () => {
    vi.useFakeTimers()
    hookMocks.desktop = false
    hookMocks.mobile = true
    const stop = vi.fn()
    hookMocks.mobileListen
      .mockRejectedValueOnce(new Error("bridge_not_ready"))
      .mockResolvedValueOnce(stop)
    hookMocks.mobileCheck.mockResolvedValue("denied")
    hookMocks.mobilePeek.mockResolvedValue(null)
    const owner = await createCommunityQueryOwner("viewer_1")
    const wrapped = makeOwnedWrapper(owner, { userId: "viewer_1", withRoute: false })
    const rendered = renderOwnedHook(
      () => useNativeSystemNotifications("viewer_1", route.frame, route.navigation, consumer),
      { wrapper: wrapped },
    )
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(hookMocks.mobileListen).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
    expect(hookMocks.mobileListen).toHaveBeenCalledTimes(2)
    rendered.unmount()
    expect(stop).toHaveBeenCalledOnce()
  })

  it("dismisses and suppresses an embedded split parent surface alongside a child thread", async () => {
    setRoute("/c/channels/server_1/thread_1")
    const parentTarget = { kind: "server" as const, serverId: "server_1", channelId: "parent_1" }
    const threadTarget = { kind: "server" as const, serverId: "server_1", channelId: "thread_1" }
    const rendered = renderHook(() => {
      useNotifications()
      useNativeSystemNotificationConversationDismissal("viewer", threadTarget, true)
      useNativeSystemNotificationConversationDismissal("viewer", parentTarget, true, { embedded: true })
    }, { wrapper })

    await waitFor(() => expect(hookMocks.dismissConversation).toHaveBeenCalledWith("viewer", threadTarget))
    await waitFor(() => expect(hookMocks.dismissConversation).toHaveBeenCalledWith("viewer", parentTarget))
    expect(presentation({ viewerUserId: "viewer", targetId: "thread_1" })).toBe(true)
    expect(presentation({ viewerUserId: "viewer", targetId: "parent_1" })).toBe(true)
    rendered.unmount()
  })

  it("pre-warms the target conversation on desktop notification activation without blocking navigation on failure", async () => {
    setRoute("/c/me/friends")
    const owner = await createCommunityQueryOwner("viewer")
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: "offline" }), { status: 503 }))
    vi.stubGlobal("fetch", fetchMock)
    hookMocks.peek.mockResolvedValueOnce(activation).mockResolvedValueOnce(null)
    const wrapped = makeOwnedWrapper(owner, { userId: "viewer" })

    const rendered = renderOwnedHook(useNotifications, { wrapper: wrapped })
    await waitFor(() => expect(route.navigation.pushImmediate).toHaveBeenCalledExactlyOnceWith("/c/channels/server_1/channel_1?seq=4"))
    await waitFor(() => expect(hookMocks.ack).toHaveBeenCalledExactlyOnceWith(activation.notificationId))
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/api/community/channels/channel_1/messages?entry=1"),
      expect.anything(),
    )
    rendered.unmount()
  })

  it("pre-warms a cached mobile conversation on activation and skips pre-warm when revoked or offline", async () => {
    hookMocks.desktop = false
    hookMocks.mobile = true
    setRoute("/c/me/friends")
    const owner = await createCommunityQueryOwner("viewer")
    await seedConversationEntry(owner.client, dmConversationEntryFixture())
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: "unavailable" }), { status: 503 }))
    vi.stubGlobal("fetch", fetchMock)

    const clicked = { notificationId: activation.notificationId, messageId: "m_new", targetId: "c1", viewerUserId: "viewer" }
    hookMocks.mobilePeek.mockResolvedValueOnce(clicked).mockResolvedValueOnce(null)
    const wrapped = makeOwnedWrapper(owner, { userId: "viewer" })
    const rendered = renderOwnedHook(useNotifications, { wrapper: wrapped })
    await waitFor(() => expect(route.navigation.pushImmediate).toHaveBeenCalledExactlyOnceWith("/c/me/c1"))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/api/community/channels/c1/messages?entry=1"),
      expect.anything(),
    ))
    rendered.unmount()

    // Revoked channel must not trigger pre-warm even on desktop activation.
    fetchMock.mockClear()
    hookMocks.desktop = true
    hookMocks.mobile = false
    owner.registry.runtime.ws.actions.revokeChannelAccess("server_1", "channel_1")
    hookMocks.peek.mockResolvedValueOnce(activation).mockResolvedValueOnce(null)
    const revokedRender = renderOwnedHook(useNotifications, { wrapper: wrapped })
    await waitFor(() => expect(hookMocks.ack).toHaveBeenCalledWith(activation.notificationId))
    expect(fetchMock).not.toHaveBeenCalled()
    revokedRender.unmount()
  })

  it("dismisses pending notifications and releases the push lock across same-channel ?seq= transitions", async () => {
    const unregisterProbe = registerAutoReloadCleanlinessProbe(() => true)
    try {
      setRoute("/c/channels/server_1/channel_1")
      armPushActivationLock(30_000)
      expect(isDocumentCleanForAutoUpdate()).toBe(false)
      hookMocks.peek.mockResolvedValueOnce(activation).mockResolvedValueOnce(null)
      const rendered = renderHook(useNotifications, { wrapper })

      await waitFor(() =>
        expect(route.navigation.pushImmediate).toHaveBeenCalledExactlyOnceWith(
          "/c/channels/server_1/channel_1?seq=4",
        ),
      )

      // Simulate same-leaf ?seq= query publication while frame updates via advanceCommunityCommittedFrame.
      route = {
        ...route,
        frame: advanceCommunityCommittedFrame(route.frame, "/c/channels/server_1/channel_1?seq=4"),
        navigation: { ...route.navigation, publishedHref: "/c/channels/server_1/channel_1?seq=4" },
      }
      rendered.rerender()

      await waitFor(() =>
        expect(hookMocks.dismiss).toHaveBeenCalledExactlyOnceWith(activation.notificationId),
      )
      expect(isDocumentCleanForAutoUpdate()).toBe(true)

      // Strip ?seq= via replace (cross-channel or post-scroll cleanup) and verify a second notification dismisses.
      const secondId = "5f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e"
      const queue = makeSessionDismissalQueue()
      queue.queue("desktop", "viewer", secondId, "/c/channels/server_1/channel_1", "channel_1")
      route = {
        ...route,
        frame: advanceCommunityCommittedFrame(route.frame, "/c/channels/server_1/channel_1"),
        navigation: { ...route.navigation, publishedHref: "/c/channels/server_1/channel_1?seq=9" },
      }
      rendered.rerender()

      await waitFor(() => expect(hookMocks.dismiss).toHaveBeenCalledWith(secondId))
      rendered.unmount()
    } finally {
      unregisterProbe()
    }
  })

  it("drains multiple pending dismissals for one pathname and stops safely on failure or retirement", async () => {
    const id1 = "11111111-1111-4111-8111-111111111111"
    const id2 = "22222222-2222-4222-8222-222222222222"
    const id3 = "33333333-3333-4333-8333-333333333333"
    const queue = makeSessionDismissalQueue()

    // Drain multiple entries sequentially.
    setRoute("/c/channels/server_1/channel_1")
    queue.queue("desktop", "viewer", id1, "/c/channels/server_1/channel_1", "channel_1")
    queue.queue("desktop", "viewer", id2, "/c/channels/server_1/channel_1", "channel_1")
    const rendered = renderHook(useNotifications, { wrapper })

    await waitFor(() => expect(hookMocks.dismiss.mock.calls).toEqual([[id1], [id2]]))
    expect(queue.peek("desktop", "viewer", "/c/channels/server_1/channel_1")).toBeNull()
    rendered.unmount()

    // Failure stops without tight-looping and resumes on focus.
    hookMocks.dismiss.mockReset()
    hookMocks.dismiss
      .mockRejectedValueOnce(new Error("native busy"))
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
    queue.queue("desktop", "viewer", id1, "/c/channels/server_1/channel_1", "channel_1")
    queue.queue("desktop", "viewer", id2, "/c/channels/server_1/channel_1", "channel_1")
    const retryRender = renderHook(useNotifications, { wrapper })

    await waitFor(() => expect(hookMocks.dismiss).toHaveBeenCalledTimes(1))
    await act(async () => {
      await Promise.resolve()
    })
    expect(hookMocks.dismiss).toHaveBeenCalledTimes(1)
    expect(queue.peek("desktop", "viewer", "/c/channels/server_1/channel_1")).toBe(id1)

    act(() => {
      window.dispatchEvent(new Event("focus"))
    })
    await waitFor(() => expect(hookMocks.dismiss.mock.calls).toEqual([[id1], [id1], [id2]]))
    expect(queue.peek("desktop", "viewer", "/c/channels/server_1/channel_1")).toBeNull()
    retryRender.unmount()

    // Unmount during completion stops draining any remaining queued IDs.
    hookMocks.dismiss.mockReset()
    let finishFirst!: () => void
    hookMocks.dismiss.mockImplementationOnce(
      () => new Promise<undefined>((resolve) => { finishFirst = () => resolve(undefined) }),
    )
    queue.queue("desktop", "viewer", id2, "/c/channels/server_1/channel_1", "channel_1")
    queue.queue("desktop", "viewer", id3, "/c/channels/server_1/channel_1", "channel_1")
    const retireRender = renderHook(useNotifications, { wrapper })

    await waitFor(() => expect(hookMocks.dismiss).toHaveBeenCalledExactlyOnceWith(id2))
    retireRender.unmount()
    await act(async () => {
      finishFirst()
      await Promise.resolve()
    })
    expect(hookMocks.dismiss).toHaveBeenCalledTimes(1)
    expect(queue.peek("desktop", "viewer", "/c/channels/server_1/channel_1")).toBe(id2)
  })

  it("navigates mobile activations with serverId directly on cold cache and preserves legacy fallback", async () => {
    hookMocks.desktop = false
    hookMocks.mobile = true
    setRoute("/c/me/friends")
    const owner = await createCommunityQueryOwner("viewer")
    const wrapped = makeOwnedWrapper(owner, { userId: "viewer" })

    const withServerAndSeq = {
      notificationId: "66666666-6666-4666-8666-666666666666",
      messageId: "m_server_seq",
      targetId: "channel_cold",
      serverId: "server_cold",
      seq: 19,
      viewerUserId: "viewer",
    }
    const withServerOnly = {
      notificationId: "77777777-7777-4777-8777-777777777777",
      messageId: "m_server_only",
      targetId: "channel_cold_2",
      serverId: "server_cold",
      viewerUserId: "viewer",
    }
    const legacyWithoutServer = {
      notificationId: "88888888-8888-4888-8888-888888888888",
      messageId: "m_legacy",
      targetId: "channel_legacy",
      viewerUserId: "viewer",
    }
    hookMocks.mobilePeek
      .mockResolvedValueOnce(withServerAndSeq)
      .mockResolvedValueOnce(withServerOnly)
      .mockResolvedValueOnce(legacyWithoutServer)
      .mockResolvedValueOnce(null)

    const rendered = renderOwnedHook(useNotifications, { wrapper: wrapped })
    await waitFor(() =>
      expect(route.navigation.pushImmediate).toHaveBeenCalledWith(
        "/c/channels/server_cold/channel_cold?seq=19",
      ),
    )
    await waitFor(() =>
      expect(route.navigation.pushImmediate).toHaveBeenCalledWith(
        "/c/channels/server_cold/channel_cold_2",
      ),
    )
    await waitFor(() =>
      expect(route.navigation.pushImmediate).toHaveBeenCalledWith("/c/messages/m_legacy"),
    )
    expect(route.navigation.pushImmediate).not.toHaveBeenCalledWith("/c/me/channel_legacy")

    setRoute("/c/channels/server_cold/channel_cold?seq=19")
    rendered.rerender()
    await waitFor(() =>
      expect(hookMocks.mobileDismiss).toHaveBeenCalledWith(withServerAndSeq.notificationId),
    )
    rendered.unmount()
  })

  it(
    "handles web SW activation SPA navigation, viewer-mismatch rejection, and dismissal without localStorage",
    async () => {
    hookMocks.desktop = false
    hookMocks.mobile = false
    setRoute("/c/channels/server_1/channel_1")
    const stopListening = vi.fn()
    let onActivate!: (
      data: {
        version: 1
        notificationId: string
        viewerUserId: string
        targetId: string
        serverId?: string
        messageId: string
        seq?: number
        href: string
        pathname: string
      },
      reply: (value: { accepted: boolean; reason?: string }) => void,
    ) => void
    hookMocks.webListen.mockImplementation((cb: typeof onActivate) => {
      onActivate = cb
      return stopListening
    })

    const rendered = renderHook(() => {
      useNotifications()
      useNativeSystemNotificationConversationDismissal("viewer", target, true)
    }, { wrapper })

    await waitFor(() =>
      expect(hookMocks.webDismissConversation).toHaveBeenCalledWith("viewer", "channel_1"),
    )
    expect(window.localStorage.length).toBe(0)
    expect(presentation({ viewerUserId: "viewer", targetId: "channel_1" })).toBe(true)

    const mismatchReply = vi.fn()
    act(() => {
      onActivate(
        makeWebActivation({
          notificationId: "v1:other:msg_1",
          viewerUserId: "other",
          targetId: "channel_2",
          serverId: "server_1",
          messageId: "msg_1",
          seq: 2,
          href: "/c/channels/server_1/channel_2?seq=2",
          pathname: "/c/channels/server_1/channel_2",
        }),
        mismatchReply,
      )
    })
    expect(mismatchReply).toHaveBeenCalledWith({ accepted: false, reason: "viewer-mismatch" })
    expect(route.navigation.pushImmediate).not.toHaveBeenCalled()

    const acceptedReply = vi.fn()
    act(() => {
      onActivate(
        makeWebActivation({
          notificationId: "v1:viewer:msg_2",
          viewerUserId: "viewer",
          targetId: "channel_2",
          serverId: "server_1",
          messageId: "msg_2",
          seq: 5,
          href: "/c/channels/server_1/channel_2?seq=5",
          pathname: "/c/channels/server_1/channel_2",
        }),
        acceptedReply,
      )
    })
    expect(route.navigation.pushImmediate).toHaveBeenCalledWith(
      "/c/channels/server_1/channel_2?seq=5",
    )
    expect(hookMocks.webDismissConversation).toHaveBeenCalledWith("viewer", "channel_2")
    expect(acceptedReply).toHaveBeenCalledWith({ accepted: true })

    rendered.unmount()
    expect(stopListening).toHaveBeenCalledOnce()

    const retiredReply = vi.fn()
    onActivate(
      makeWebActivation({
        notificationId: "v1:viewer:msg_3",
        viewerUserId: "viewer",
        targetId: "channel_2",
        messageId: "msg_3",
        href: "/c/me/channel_2",
        pathname: "/c/me/channel_2",
      }),
      retiredReply,
    )
    expect(retiredReply).toHaveBeenCalledWith({ accepted: false, reason: "unavailable" })
  })

  it(
    "wakes mobile activation drain on native resume/pageshow without visibilitychange and emits zero-PII diag",
    async () => {
      hookMocks.lifecycleHandlers = null
      hookMocks.lifecycleUnlisten.mockReset()
      hookMocks.reportClientError.mockReset()
      setupMobilePlatform({ granted: true })

      setRoute("/c/me")
      const owner = await createCommunityQueryOwner("viewer")
      const wrapped = makeOwnedWrapper(owner, { userId: "viewer" })
      const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
      const rendered = renderOwnedHook(useNotifications, { wrapper: wrapped })
      try {
        await waitFor(() => expect(hookMocks.lifecycleHandlers).not.toBeNull())
        await waitFor(() => expect(hookMocks.mobilePeek).toHaveBeenCalledTimes(1))
        expect(hookMocks.reportClientError).not.toHaveBeenCalled()

        let resolveResumePeek!: (
          value: {
            notificationId: string
            messageId: string
            targetId: string
            viewerUserId: string
            serverId: string
            seq: number
          } | null,
        ) => void
        hookMocks.mobilePeek
          .mockImplementationOnce(
            () => new Promise((resolve) => {
              resolveResumePeek = resolve
            }),
          )
          .mockResolvedValueOnce(null)

        armPushActivationLock(30_000)
        expect(isDocumentCleanForAutoUpdate()).toBe(false)
        act(() => {
          hookMocks.lifecycleHandlers?.resumed()
        })
        expect(isDocumentCleanForAutoUpdate()).toBe(false)
        await waitFor(() => expect(resolveResumePeek).toBeTypeOf("function"))
        expect(isDocumentCleanForAutoUpdate()).toBe(false)

        resolveResumePeek({
          notificationId: "99999999-9999-4999-8999-999999999999",
          messageId: "msg_warm_1",
          targetId: "channel_warm",
          viewerUserId: "viewer",
          serverId: "server_warm",
          seq: 11,
        })

        await waitFor(() =>
          expect(route.navigation.pushImmediate).toHaveBeenCalledWith(
            "/c/channels/server_warm/channel_warm?seq=11",
          ),
        )
        await waitFor(() =>
          expect(hookMocks.mobileAckActivation).toHaveBeenCalledWith(
            "99999999-9999-4999-8999-999999999999",
          ),
        )
        expect(hookMocks.reportClientError).toHaveBeenCalledWith(
          "Mobile push activation wake",
          expect.objectContaining({
            kind: "mobile_push_wake",
            boundary: "mobile_push_wake",
            code: "navigated",
            noStack: true,
            breadcrumbs: [],
            force: true,
            state: expect.objectContaining({
              wakeSource: "resume",
              wakeOutcome: "navigated",
            }),
          }),
        )
        const serializedReport = JSON.stringify(hookMocks.reportClientError.mock.calls[0])
        expect(serializedReport).not.toContain("msg_warm_1")
        expect(serializedReport).not.toContain("channel_warm")
        expect(serializedReport).not.toContain("server_warm")
        expect(serializedReport).not.toContain("99999999-9999-4999-8999-999999999999")

        hookMocks.reportClientError.mockClear()
        hookMocks.mobilePeek.mockResolvedValue(null)
        act(() => {
          window.dispatchEvent(new Event("pageshow"))
          document.dispatchEvent(new Event("resume"))
          window.dispatchEvent(new Event("online"))
        })
        await waitFor(() => expect(hookMocks.mobilePeek.mock.calls.length).toBeGreaterThanOrEqual(4))
        expect(hookMocks.reportClientError).not.toHaveBeenCalled()

        rendered.unmount()
        expect(hookMocks.lifecycleUnlisten).toHaveBeenCalledOnce()
      } finally {
        removeProbe()
      }
    },
  )

  it(
    "keeps mobile push wake, suppression, dismissal, and registration sync alive across mid-session epoch updates",
    async () => {
      hookMocks.desktop = false
      hookMocks.mobile = true
      let releaseCheckPermission!: (value: "granted") => void
      hookMocks.mobileCheck
        .mockResolvedValueOnce("granted")
        .mockImplementationOnce(
          () => new Promise<"granted">((resolve) => {
            releaseCheckPermission = resolve
          }),
        )
      hookMocks.mobileSnapshot.mockResolvedValue({
        installationId: "11111111-1111-4111-8111-111111111111",
        platform: "android",
        providerEnvironment: "production",
        providerToken: "0123456789abcdef",
      })
      hookMocks.mobilePost.mockResolvedValue(undefined)
      hookMocks.mobileAck.mockResolvedValue(undefined)
      hookMocks.mobilePeek.mockReset()
      hookMocks.mobilePeek.mockResolvedValueOnce(null)

      setRoute("/c/channels/server_1/channel_1")
      const owner = await createCommunityQueryOwner("viewer")
      const wrapped = makeOwnedWrapper(owner, { userId: "viewer" })
      const rendered = renderOwnedHook(
        () => {
          const dismissConv = useNotifications()
          useNativeSystemNotificationConversationDismissal("viewer", target, true)
          return dismissConv
        },
        { wrapper: wrapped },
      )

      await waitFor(() => expect(hookMocks.mobilePeek).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(hookMocks.mobilePost).toHaveBeenCalledTimes(1))
      expect(presentation({ viewerUserId: "viewer", targetId: "channel_1" })).toBe(true)

      act(() => {
        owner.registry.runtime.ws.actions.revokeServerAccess("unrelated_server")
        owner.registry.runtime.ws.actions.beginChannelMembershipChange("server_1", "unrelated_channel")
        owner.registry.runtime.ws.actions.revokeChannelAccess("server_1", "unrelated_channel_2")
      })

      expect(presentation({ viewerUserId: "viewer", targetId: "channel_1" })).toBe(true)

      hookMocks.mobileDismissConversation.mockClear()
      hookMocks.reportClientError.mockClear()
      hookMocks.mobilePeek
        .mockResolvedValueOnce({
          notificationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          messageId: "msg_after_epoch",
          targetId: "channel_2",
          viewerUserId: "viewer",
          serverId: "server_1",
          seq: 7,
        })
        .mockResolvedValueOnce(null)

      act(() => {
        hookMocks.lifecycleHandlers?.resumed()
      })

      await waitFor(() => expect(releaseCheckPermission).toBeTypeOf("function"))
      act(() => {
        owner.registry.runtime.ws.actions.revokeServerAccess("another_server")
        releaseCheckPermission("granted")
      })

      await waitFor(() =>
        expect(route.navigation.pushImmediate).toHaveBeenCalledWith(
          "/c/channels/server_1/channel_2?seq=7",
        ),
      )
      await waitFor(() =>
        expect(hookMocks.mobileAckActivation).toHaveBeenCalledWith(
          "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        ),
      )
      await waitFor(() => expect(hookMocks.mobilePost).toHaveBeenCalledTimes(2))
      await waitFor(() => expect(hookMocks.mobileDismissConversation).toHaveBeenCalled())
      expect(hookMocks.reportClientError).toHaveBeenCalledWith(
        "Mobile push activation wake",
        expect.objectContaining({
          kind: "mobile_push_wake",
          code: "navigated",
        }),
      )
      expect(hookMocks.reportClientError).not.toHaveBeenCalledWith(
        "Mobile push activation wake",
        expect.objectContaining({ code: "peek_failed" }),
      )

      rendered.unmount()
    },
  )

  it(
    "keeps desktop and web notification activation, suppression, and dismissal alive across mid-session epoch updates",
    async () => {
      for (const platform of ["desktop", "web"] as const) {
        vi.clearAllMocks()
        hookMocks.desktop = platform === "desktop"
        hookMocks.mobile = false
        consumer.current = null
        intentRevision = 0
        setRoute("/c/channels/server_1/channel_1")
        let desktopWake!: () => void
        let webHandler!: (
          data: {
            viewerUserId: string
            targetId: string
            serverId?: string
            messageId: string
            seq?: number
            href: string
          },
          reply: (result: { accepted: boolean; reason?: string }) => void,
        ) => void
        hookMocks.listen.mockImplementation(async (cb) => {
          desktopWake = cb
          return () => undefined
        })
        hookMocks.peek.mockResolvedValueOnce(null)
        hookMocks.ack.mockResolvedValue(undefined)
        hookMocks.dismissConversation.mockResolvedValue(undefined)
        hookMocks.webDismissConversation.mockResolvedValue(undefined)
        hookMocks.webListen.mockImplementation((handler) => {
          webHandler = handler
          return () => undefined
        })

        const owner = await createCommunityQueryOwner("viewer")
        const wrapped = makeOwnedWrapper(owner, { userId: "viewer" })
        const rendered = renderOwnedHook(
          () => {
            useNotifications()
            useNativeSystemNotificationConversationDismissal("viewer", target, true)
          },
          { wrapper: wrapped },
        )

        if (platform === "desktop") {
          await waitFor(() => expect(hookMocks.peek).toHaveBeenCalledTimes(1))
        } else {
          await waitFor(() => expect(hookMocks.webListen).toHaveBeenCalledTimes(1))
        }

        act(() => {
          owner.registry.runtime.ws.actions.revokeServerAccess("other_server")
          owner.registry.runtime.ws.actions.beginChannelMembershipChange("server_1", "other_channel")
        })

        expect(presentation({ viewerUserId: "viewer", targetId: "channel_1" })).toBe(true)

        if (platform === "desktop") {
          hookMocks.peek.mockResolvedValueOnce(activation).mockResolvedValueOnce(null)
          act(() => {
            desktopWake()
          })
          await waitFor(() =>
            expect(route.navigation.pushImmediate).toHaveBeenCalledWith(
              "/c/channels/server_1/channel_1?seq=4",
            ),
          )
          await waitFor(() => expect(hookMocks.ack).toHaveBeenCalledWith(activation.notificationId))
        } else {
          const reply = vi.fn()
          act(() => {
            webHandler(
              {
                viewerUserId: "viewer",
                targetId: "channel_1",
                serverId: "server_1",
                messageId: "message_1",
                seq: 4,
                href: "/c/channels/server_1/channel_1?seq=4",
              },
              reply,
            )
          })
          expect(reply).toHaveBeenCalledWith({ accepted: true })
          expect(route.navigation.pushImmediate).toHaveBeenCalledWith(
            "/c/channels/server_1/channel_1?seq=4",
          )
          await waitFor(() =>
            expect(hookMocks.webDismissConversation).toHaveBeenCalledWith("viewer", "channel_1"),
          )
        }

        rendered.unmount()
      }
    },
  )

  it(
    "still aborts immediately on logout, account switch, offline registry, and unmount with zero peek_failed telemetry",
    async () => {
      hookMocks.desktop = false
      hookMocks.mobile = true
      hookMocks.mobileCheck.mockResolvedValue("denied")
      hookMocks.mobilePeek.mockReset()
      hookMocks.mobilePeek.mockResolvedValueOnce(null)

      setRoute("/c/channels/server_1/channel_1")
      const owner = await createCommunityQueryOwner("viewer")
      let activeViewer: string | null = "viewer"
      owner.registry.bindAuthentication(() => activeViewer, async () => {})
      owner.registry.confirmAuthentication()

      const wrapped = makeOwnedWrapper(owner, { userId: "viewer" })
      const rendered = renderOwnedHook(
        () => {
          useNotifications()
          useNativeSystemNotificationConversationDismissal("viewer", target, true)
        },
        { wrapper: wrapped },
      )

      await waitFor(() => expect(hookMocks.mobilePeek).toHaveBeenCalledTimes(1))
      expect(presentation({ viewerUserId: "viewer", targetId: "channel_1" })).toBe(true)

      let resolveStalePeek!: (
        value: {
          notificationId: string
          messageId: string
          targetId: string
          viewerUserId: string
          serverId: string
          seq: number
        } | null,
      ) => void
      hookMocks.mobilePeek.mockImplementationOnce(
        () => new Promise((resolve) => {
          resolveStalePeek = resolve
        }),
      )
      hookMocks.reportClientError.mockClear()

      act(() => {
        hookMocks.lifecycleHandlers?.resumed()
      })
      await waitFor(() => expect(resolveStalePeek).toBeTypeOf("function"))
      const retainedPresentation = (
        window as Window & { alookNativeNotificationPresentationV1?: (value: unknown) => boolean }
      ).alookNativeNotificationPresentationV1!

      activeViewer = "other_account"
      expect(retainedPresentation({ viewerUserId: "viewer", targetId: "channel_1" })).toBe(false)

      act(() => {
        owner.registry.bindAuthentication(() => activeViewer, async () => {})
      })
      expect(presentation({ viewerUserId: "viewer", targetId: "channel_1" })).toBeUndefined()
      expect(retainedPresentation({ viewerUserId: "viewer", targetId: "channel_1" })).toBe(false)

      resolveStalePeek({
        notificationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        messageId: "msg_stale",
        targetId: "channel_2",
        viewerUserId: "viewer",
        serverId: "server_1",
        seq: 9,
      })

      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(route.navigation.pushImmediate).not.toHaveBeenCalled()
      expect(hookMocks.mobileAckActivation).not.toHaveBeenCalled()
      expect(hookMocks.reportClientError).not.toHaveBeenCalled()

      await owner.registry.cleanup()
      rendered.unmount()
      expect(presentation({ viewerUserId: "viewer", targetId: "channel_1" })).toBeUndefined()
    },
  )

  it(
    "catches retired-owner nativeCommand AbortError in conversation dismissal drain without sync throw",
    async () => {
      hookMocks.desktop = true
      hookMocks.mobile = false
      setRoute("/c/channels/server_1/channel_1")
      const owner = await createCommunityQueryOwner("viewer")
      let activeViewer: string | null = "viewer"
      owner.registry.bindAuthentication(() => activeViewer, async () => {})
      owner.registry.confirmAuthentication()

      const conversationQueue = createNativeSystemNotificationConversationDismissalQueue({
        getItem: (storageKey) => window.localStorage.getItem(storageKey),
        setItem: (storageKey, value) => window.localStorage.setItem(storageKey, value),
        removeItem: (storageKey) => window.localStorage.removeItem(storageKey),
      })

      const wrapped = makeOwnedWrapper(owner, { userId: "viewer" })
      const rendered = renderOwnedHook(useNotifications, { wrapper: wrapped })
      await waitFor(() => expect(hookMocks.peek).toHaveBeenCalledTimes(1))

      try {
        await withNoUncaughtErrors(async () => {
          expect(conversationQueue.queue("desktop", "viewer", target)).toBe(true)
          activeViewer = "other_account"
          act(() => {
            window.dispatchEvent(new Event("focus"))
          })
          await act(async () => {
            await Promise.resolve()
            await Promise.resolve()
          })
          expect(hookMocks.dismissConversation).not.toHaveBeenCalled()
          expect(conversationQueue.pending("desktop", "viewer")).toHaveLength(1)
        })
      } finally {
        rendered.unmount()
      }
    },
  )

  it(
    "catches retired-owner nativeCommand AbortError in pending notification dismissal without sync throw",
    async () => {
      hookMocks.desktop = true
      hookMocks.mobile = false
      setRoute("/c/channels/server_1/channel_1")
      const owner = await createCommunityQueryOwner("viewer")
      let activeViewer: string | null = "viewer"
      owner.registry.bindAuthentication(() => activeViewer, async () => {})
      owner.registry.confirmAuthentication()

      const pendingQueue = makeSessionDismissalQueue()
      const wrapped = makeOwnedWrapper(owner, { userId: "viewer" })
      const rendered = renderOwnedHook(useNotifications, { wrapper: wrapped })
      await waitFor(() => expect(hookMocks.peek).toHaveBeenCalledTimes(1))

      try {
        await withNoUncaughtErrors(async () => {
          const pendingId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
          expect(
            pendingQueue.queue(
              "desktop",
              "viewer",
              pendingId,
              "/c/channels/server_1/channel_1",
              "channel_1",
            ),
          ).toBe(true)
          const realGetItem = Storage.prototype.getItem
          let retiredOnPeek = false
          const getItemSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (
            this: Storage,
            storageKey: string,
          ) {
            const result = realGetItem.call(this, storageKey)
            if (this === window.sessionStorage && !retiredOnPeek) {
              retiredOnPeek = true
              activeViewer = "other_account"
            }
            return result
          })
          try {
            act(() => {
              window.dispatchEvent(new Event("focus"))
            })
            await act(async () => {
              await Promise.resolve()
              await Promise.resolve()
            })
          } finally {
            getItemSpy.mockRestore()
          }
          expect(retiredOnPeek).toBe(true)
          expect(hookMocks.dismiss).not.toHaveBeenCalled()
          expect(
            pendingQueue.peek("desktop", "viewer", "/c/channels/server_1/channel_1"),
          ).toBe(pendingId)
        })
      } finally {
        rendered.unmount()
      }
    },
  )

  it("routes a cold mobile DM tap directly and triggers prewarm when targetKind is dm", async () => {
    hookMocks.desktop = false
    hookMocks.mobile = true
    setRoute("/c/me/friends")
    const owner = await createCommunityQueryOwner("viewer")
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: "offline" }), { status: 503 }))
    vi.stubGlobal("fetch", fetchMock)
    const clicked = {
      notificationId: activation.notificationId,
      messageId: "m_cold_dm",
      targetId: "dm_cold",
      targetKind: "dm" as const,
      viewerUserId: "viewer",
      seq: 9,
    }
    hookMocks.mobilePeek.mockResolvedValueOnce(clicked).mockResolvedValueOnce(null)
    const wrapped = makeOwnedWrapper(owner, { userId: "viewer" })

    const rendered = renderOwnedHook(useNotifications, { wrapper: wrapped })
    await waitFor(() => {
      expect(route.navigation.pushImmediate).toHaveBeenCalledExactlyOnceWith("/c/me/dm_cold?seq=9")
    })
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("/api/community/channels/dm_cold/messages?entry=1"),
        expect.anything(),
      )
    })
    rendered.unmount()
  })

  it("emits zero-PII notification_pipeline telemetry on web tap outcomes and dismiss errors", async () => {
    hookMocks.desktop = false
    hookMocks.mobile = false
    hookMocks.reportClientError.mockReset()
    let activateHandler: ((
      data: {
        version: 1
        notificationId: string
        viewerUserId: string
        targetId: string
        messageId: string
        href: string
        pathname: string
      },
      reply: (result: { accepted: boolean; reason?: string }) => void,
    ) => void) | null = null
    hookMocks.webListen.mockImplementation((handler) => {
      activateHandler = handler
      return vi.fn()
    })
    hookMocks.webDismissConversation.mockRejectedValueOnce(new Error("sw unavailable"))
    setRoute("/c/me")
    const owner = await createCommunityQueryOwner("viewer")
    const wrapped = makeOwnedWrapper(owner, { userId: "viewer" })
    const rendered = renderOwnedHook(useNotifications, { wrapper: wrapped })
    await waitFor(() => expect(activateHandler).toBeTypeOf("function"))

    const mismatchReply = vi.fn()
    activateHandler!(
      makeWebActivation({
        notificationId: "v1:other:m1",
        viewerUserId: "other_viewer",
        targetId: "dm_1",
        messageId: "m1",
        href: "/c/me/dm_1",
        pathname: "/c/me/dm_1",
      }),
      mismatchReply,
    )
    expect(mismatchReply).toHaveBeenCalledWith({ accepted: false, reason: "viewer-mismatch" })
    expect(hookMocks.reportClientError).toHaveBeenCalledWith(
      "Notification tap: stale",
      expect.objectContaining({
        kind: "notification_pipeline",
        state: { notifStage: "tap", notifOutcome: "stale" },
      }),
    )

    const okReply = vi.fn()
    activateHandler!(
      makeWebActivation({
        notificationId: "v1:viewer:m2",
        viewerUserId: "viewer",
        targetId: "dm_2",
        messageId: "m2",
        href: "/c/me/dm_2",
        pathname: "/c/me/dm_2",
      }),
      okReply,
    )
    expect(okReply).toHaveBeenCalledWith({ accepted: true })
    await waitFor(() => {
      expect(hookMocks.reportClientError).toHaveBeenCalledWith(
        "Notification dismiss: error",
        expect.objectContaining({
          kind: "notification_pipeline",
          state: { notifStage: "dismiss", notifOutcome: "error" },
        }),
      )
    })
    expect(hookMocks.reportClientError).toHaveBeenCalledWith(
      "Notification tap: ok",
      expect.objectContaining({
        kind: "notification_pipeline",
        state: { notifStage: "tap", notifOutcome: "ok" },
      }),
    )

    rendered.unmount()
    const staleReply = vi.fn()
    activateHandler!(
      makeWebActivation({
        notificationId: "v1:viewer:m3",
        viewerUserId: "viewer",
        targetId: "dm_3",
        messageId: "m3",
        href: "/c/me/dm_3",
        pathname: "/c/me/dm_3",
      }),
      staleReply,
    )
    expect(staleReply).toHaveBeenCalledWith({ accepted: false, reason: "unavailable" })
  })

  it("routes mobile activations with canonical deepLinkPath, syncs Live Activity tokens, and clears Direct Reply token on viewer switch", async () => {
    const laStart = "a".repeat(64)
    setupMobilePlatform({
      granted: true,
      snapshot: {
        installationId: "123e4567-e89b-42d3-a456-426614174000",
        platform: "ios",
        providerEnvironment: "production",
        providerToken: "token-00000000000",
        capabilities: ["live_activity_ios"],
        liveActivityStartToken: laStart,
      },
    })
    hookMocks.mobilePostLiveActivityToken.mockResolvedValue(undefined)
    hookMocks.mobilePeek
      .mockReset()
      .mockResolvedValueOnce({
        notificationId: "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
        messageId: "msg_live",
        targetId: "ch_1",
        viewerUserId: "viewer",
        deepLinkPath: "/c/me/bots",
      })
      .mockResolvedValue(null)

    const pushImmediate = vi.fn()
    const route = {
      frame: { pathname: "/c/me", href: "/c/me" },
      navigation: {
        publishedHref: "/c/me",
        navigationPending: false,
        pushImmediate,
        captureIntent: () => () => true,
      },
    }
    const consumer = { current: null }
    const owner = await createCommunityQueryOwner("viewer")
    const rendered = renderOwnedHook(
      ({ userId }: { userId: string }) =>
        useNativeSystemNotifications(userId, route.frame as never, route.navigation as never, consumer),
      {
        initialProps: { userId: "viewer" },
        wrapper: makeOwnedWrapper(owner, { userId: "viewer", withRoute: false }),
      },
    )

    await waitFor(() => {
      expect(pushImmediate).toHaveBeenCalledWith("/c/me/bots")
      expect(hookMocks.mobilePostLiveActivityToken).toHaveBeenCalledWith(
        {
          installationId: "123e4567-e89b-42d3-a456-426614174000",
          kind: "start",
          token: laStart,
        },
        fetch,
        expect.objectContaining({ accountId: "viewer" }),
      )
    })

    rendered.rerender({ userId: "viewer_2" })
    await waitFor(() => {
      expect(hookMocks.mobileClearDirectReply).toHaveBeenCalledTimes(1)
    })
    rendered.unmount()
  })

  it("reports zero-PII classified peek_failed without polluting notification_pipeline tap_error, while navigate_failed and ack_failed still emit tap_error", async () => {
    hookMocks.desktop = false
    hookMocks.mobile = true
    hookMocks.reportClientError.mockReset()
    setRoute("/c/me")
    const owner = await createCommunityQueryOwner("viewer")
    const wrapped = makeOwnedWrapper(owner, { userId: "viewer" })

    // 1. peek_failed must emit mobile_push_wake with zero-PII error.name and ZERO notification_pipeline tap_error.
    hookMocks.mobilePeek.mockRejectedValueOnce(new Error("store_unavailable: /data/user/0/secret"))
    const peekFailRendered = renderOwnedHook(useNotifications, { wrapper: wrapped })
    await waitFor(() => {
      expect(hookMocks.reportClientError).toHaveBeenCalledWith(
        { name: "store_unavailable", message: "Mobile push activation wake" },
        expect.objectContaining({
          kind: "mobile_push_wake",
          code: "peek_failed",
          state: expect.objectContaining({ wakeSource: "mount", wakeOutcome: "peek_failed" }),
        }),
      )
    })
    const notifPipelineCallsAfterPeekFail = (hookMocks.reportClientError.mock.calls as unknown[][]).filter(
      (call) => (call[1] as { kind?: string } | undefined)?.kind === "notification_pipeline",
    )
    expect(notifPipelineCallsAfterPeekFail).toEqual([])
    expect(JSON.stringify(hookMocks.reportClientError.mock.calls)).not.toContain("/data/user/0/secret")
    peekFailRendered.unmount()

    // 2. navigate_failed MUST still emit notification_pipeline tap_error.
    hookMocks.reportClientError.mockReset()
    hookMocks.mobilePeek.mockResolvedValueOnce({
      notificationId: activation.notificationId,
      messageId: "m_nav_fail",
      targetId: "dm_1",
      targetKind: "dm" as const,
      viewerUserId: "viewer",
    })
    vi.mocked(route.navigation.pushImmediate).mockImplementationOnce(() => {
      throw new Error("router offline")
    })
    const navFailRendered = renderOwnedHook(useNotifications, { wrapper: wrapped })
    await waitFor(() => {
      expect(hookMocks.reportClientError).toHaveBeenCalledWith(
        "Notification tap: error",
        expect.objectContaining({
          kind: "notification_pipeline",
          state: expect.objectContaining({ notifStage: "tap", notifOutcome: "error" }),
        }),
      )
    })
    navFailRendered.unmount()

    // 3. ack_failed MUST still emit notification_pipeline tap_error.
    hookMocks.reportClientError.mockReset()
    hookMocks.mobilePeek.mockResolvedValueOnce({
      notificationId: activation.notificationId,
      messageId: "m_ack_fail",
      targetId: "dm_2",
      targetKind: "dm" as const,
      viewerUserId: "viewer",
    }).mockResolvedValueOnce(null)
    hookMocks.mobileAckActivation.mockRejectedValueOnce(new Error("ipc timeout"))
    const ackFailRendered = renderOwnedHook(useNotifications, { wrapper: wrapped })
    await waitFor(() => {
      expect(hookMocks.reportClientError).toHaveBeenCalledWith(
        "Notification tap: error",
        expect.objectContaining({
          kind: "notification_pipeline",
          state: expect.objectContaining({ notifStage: "tap", notifOutcome: "error" }),
        }),
      )
    })
    ackFailRendered.unmount()
  })

  it("dispatches open_panel(tasks) deep-links to /c/me and opens the shell Tasks panel", async () => {
    hookMocks.desktop = false
    hookMocks.mobile = true
    hookMocks.mobilePeek
      .mockReset()
      .mockResolvedValueOnce({
        notificationId: "9f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
        messageId: "live_status",
        targetId: "live_status",
        viewerUserId: "viewer",
        deepLinkPath: "/c/me?panel=tasks",
      })
      .mockResolvedValue(null)

    const pushImmediate = vi.fn()
    const panelRoute = {
      frame: { pathname: "/c/channels/srv_1/ch_1", href: "/c/channels/srv_1/ch_1" },
      navigation: {
        publishedHref: "/c/channels/srv_1/ch_1",
        navigationPending: false,
        pushImmediate,
        captureIntent: () => () => true,
      },
    }
    const consumer = { current: null }
    const owner = await createCommunityQueryOwner("viewer")
    const rendered = renderOwnedHook(
      () =>
        useNativeSystemNotifications(
          "viewer",
          panelRoute.frame as never,
          panelRoute.navigation as never,
          consumer,
        ),
      { wrapper: makeOwnedWrapper(owner, { userId: "viewer", withRoute: false }) },
    )

    await waitFor(() => {
      expect(pushImmediate).toHaveBeenCalledWith("/c/me")
      expect(owner.registry.runtime.ui.get().tasksPanelOpen).toBe(true)
    })
    rendered.unmount()
  })

  it("finishes web push.e2e_dispatch with navigate_failed if pushImmediate throws", async () => {
    const analytics = await import("@/lib/analytics-foundation")
    analytics.resetAnalyticsFoundationForTests()
    const sendBeacon = vi.fn<(url: string, data?: BodyInit | null) => boolean>(() => true)
    Object.defineProperty(navigator, "sendBeacon", { configurable: true, writable: true, value: sendBeacon })
    hookMocks.desktop = false
    hookMocks.mobile = false
    let capturedActivate: ((data: unknown, reply: (r: unknown) => void) => void) | undefined
    hookMocks.webListen.mockImplementationOnce((cb: (data: unknown, reply: (r: unknown) => void) => void) => {
      capturedActivate = cb
      return () => undefined
    })

    const webRoute = {
      frame: { pathname: "/c/me", href: "/c/me" },
      navigation: {
        publishedHref: "/c/me",
        navigationPending: false,
        pushImmediate: vi.fn(() => { throw new Error("router fail") }),
        captureIntent: () => () => true,
      },
    }
    const owner = await createCommunityQueryOwner("viewer")
    const rendered = renderOwnedHook(
      () =>
        useNativeSystemNotifications(
          "viewer",
          webRoute.frame as never,
          webRoute.navigation as never,
          { current: null },
        ),
      { wrapper: makeOwnedWrapper(owner, { userId: "viewer", withRoute: false }) },
    )
    try {
      await waitFor(() => expect(capturedActivate).toBeTypeOf("function"))
      expect(() => capturedActivate!({
        version: 1,
        notificationId: "v1:viewer:m1",
        viewerUserId: "viewer",
        targetId: "ch_web_fail",
        serverId: "srv_1",
        messageId: "m1",
        href: "/c/channels/srv_1/ch_web_fail",
        pathname: "/c/channels/srv_1/ch_web_fail",
      }, vi.fn())).toThrow("router fail")
      analytics.flushAnalyticsEvents()
      const payloads = await Promise.all(
        sendBeacon.mock.calls.map(async (c) => {
          const text = await (c[1] as Blob).text()
          return JSON.parse(text) as { events: Array<Record<string, unknown>> }
        }),
      )
      expect(payloads.flatMap((p) => p.events).filter((e) => e.name === "push.e2e_dispatch")).toEqual([
        expect.objectContaining({
          surface: "web",
          target: "click_land",
          outcome: "error",
          errorCode: "navigate_failed",
        }),
      ])
    } finally {
      rendered.unmount()
      analytics.resetAnalyticsFoundationForTests()
    }
  })

})
