import React from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { USE_SERVER_DEFAULT, type NotifLevel } from "@alook/shared"
import { fireEvent, screen } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import { ChannelHeader, type ChannelNotifLevel } from "../channel-header"
import { CommunityRouteContext } from "@/components/community/shell/community-route-context"
import type { Breakpoint } from "@/hooks/use-mobile"
import { normalizeCommunityHref } from "@/lib/community/navigation/community-route"

const mocks = vi.hoisted(() => ({
  breakpoint: "desktop" as Breakpoint,
  threadMountCount: 0,
  channelNotifs: {} as Record<string, string>,
  setNotifMutate: vi.fn(),
  threadSurfaceProps: null as null | {
    notificationLevel: ChannelNotifLevel
    inheritedNotificationLevel?: NotifLevel
    onSetNotificationLevel: (level: ChannelNotifLevel) => void
    serverId: string | null
    parentChannelId: string | null
  },
}))

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }))
vi.mock("@/contexts/community/current-user", () => ({
  useCurrentUser: () => ({ id: "viewer", name: "Viewer", avatar: "V" }),
}))
vi.mock("@/hooks/use-mobile", () => ({
  useBreakpoint: () => mocks.breakpoint,
  useIsMobile: () => mocks.breakpoint === "mobile",
}))
vi.mock("./dm-view", () => ({
  DmView: ({ dmId }: { dmId: string }) => React.createElement("div", { "data-testid": `dm-backdrop-${dmId}` }),
}))
vi.mock("@/hooks/community/use-channel-metadata", () => ({
  useChannelMetadata: () => ({
    status: "readable",
    identityKnown: true,
    data: {
      id: "th-gdm-1",
      type: "thread",
      serverId: null,
      parentChannelId: "gdm-1",
      parentMessageId: "msg-1",
      creatorId: "viewer",
      name: "Side topic",
    },
  }),
}))
vi.mock("@/lib/community-db/projections", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/community-db/projections")>(),
  useDmProjection: () => [],
  useRouteChannelProjection: () => ({
    id: "th-gdm-1",
    type: "thread",
    serverId: null,
    parentChannelId: "gdm-1",
    parentMessageId: "msg-1",
    creatorId: "viewer",
    name: "Side topic",
  }),
}))
vi.mock("@/hooks/community/use-group-dm-thread-route", () => ({
  useGroupDmThreadRouteLifecycle: () => ({ anchorSeq: null }),
}))
vi.mock("@/hooks/community/use-server-panels", () => ({
  useChannelPresence: () => undefined,
}))
vi.mock("@/hooks/community/use-thread-split-mode", () => ({
  useThreadSplitMode: () => ({ modeMarkerRef: { current: null }, mode: "full" }),
}))
vi.mock("@/components/community/members/channel-member-view-model", () => ({
  useChannelMemberViewModel: () => ({
    canShowLeaveChannel: false,
    onLeaveChannel: undefined,
    composerMembers: [],
    composerMentionCandidates: [],
    memberPanelProps: {},
    manageMembersDialog: null,
    resolveUserName: () => "Viewer",
  }),
}))
vi.mock("@/hooks/community/use-notification-settings", () => ({
  useNotificationSettings: () => ({
    server: {},
    channel: mocks.channelNotifs,
  }),
}))
vi.mock("@/hooks/community/mutations", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/hooks/community/mutations")>(),
  useSetChannelNotif: () => ({ mutate: mocks.setNotifMutate }),
}))
vi.mock("../thread-channel-surface", () => ({
  ThreadChannelSurface: (props: {
    channelName: string
    serverId: string | null
    parentChannelId: string | null
    notificationLevel: ChannelNotifLevel
    inheritedNotificationLevel?: NotifLevel
    onSetNotificationLevel: (level: ChannelNotifLevel) => void
  }) => {
    mocks.threadSurfaceProps = props
    const mountedRef = React.useRef(false)
    React.useEffect(() => {
      if (!mountedRef.current) {
        mountedRef.current = true
        mocks.threadMountCount += 1
      }
    }, [])
    return React.createElement("div", { "data-testid": "group-dm-thread-surface" }, React.createElement(ChannelHeader, {
      channel: props.channelName,
      kind: "thread",
      rightPanel: null,
      onToggle: vi.fn(),
      noServerDefaultNotif: props.serverId === null && props.parentChannelId === null,
      defaultNotifLabel: props.serverId === null && props.parentChannelId !== null ? "Use group default" : undefined,
      notifLevel: props.notificationLevel,
      inheritedNotifLevel: props.inheritedNotificationLevel,
      onSetNotifLevel: props.onSetNotificationLevel,
    }))
  },
}))

import { DmRoute } from "./dm-route"

describe("Group DM thread notification inheritance", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} })
    mocks.breakpoint = "desktop"
    mocks.threadMountCount = 0
    mocks.channelNotifs = {}
    mocks.setNotifMutate.mockReset()
    mocks.threadSurfaceProps = null
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("inherits the parent Group DM notification level instead of defaulting to All Messages", async () => {
    mocks.channelNotifs = { "gdm-1": "Nothing" }

    renderCommunity(React.createElement(DmRoute, { dmId: "th-gdm-1" }))

    expect(mocks.threadSurfaceProps?.notificationLevel).toBe(USE_SERVER_DEFAULT)
    expect(mocks.threadSurfaceProps?.inheritedNotificationLevel).toBe("Nothing")

    const trigger = screen.getByRole("button", { name: "Channel notifications" })
    expect(trigger).toHaveAttribute("data-notif-state", "muted")

    fireEvent.click(trigger)
    const groupDefault = await screen.findByRole("menuitemradio", { name: /Use group default/ })
    expect(groupDefault).toHaveAttribute("aria-checked", "true")
    expect(groupDefault).toHaveTextContent("Currently: Muted")

    fireEvent.click(screen.getByRole("menuitem", { name: "Unmute channel" }))
    expect(mocks.setNotifMutate).toHaveBeenCalledWith(
      { channelId: "th-gdm-1", level: "All Messages" },
      expect.any(Object),
    )
  })

  it("clears an explicit thread override back to the parent Group DM default", async () => {
    mocks.channelNotifs = {
      "gdm-1": "Only @mentions",
      "th-gdm-1": "All Messages",
    }

    renderCommunity(React.createElement(DmRoute, { dmId: "th-gdm-1" }))

    expect(mocks.threadSurfaceProps?.notificationLevel).toBe("All Messages")
    expect(mocks.threadSurfaceProps?.inheritedNotificationLevel).toBe("Only @mentions")

    fireEvent.click(screen.getByRole("button", { name: "Channel notifications" }))
    const groupDefault = await screen.findByRole("menuitemradio", { name: /Use group default/ })
    expect(groupDefault).toHaveAttribute("aria-checked", "false")
    expect(groupDefault).toHaveTextContent("Currently: Mentions only")

    fireEvent.click(groupDefault)
    expect(mocks.setNotifMutate).toHaveBeenCalledWith(
      { channelId: "th-gdm-1", level: USE_SERVER_DEFAULT },
      expect.any(Object),
    )
  })

  it("keeps the Group DM thread surface mounted without remounting across desktop and mobile breakpoints", () => {
    const makeFrame = (breakpoint: Breakpoint) => ({
      breakpoint,
      frame: { ...normalizeCommunityHref("/c/me/th-gdm-1"), revision: 0 },
      navigation: {
        entryIntent: null,
        captureIntent: () => () => true,
        publishedHref: "/c/me/th-gdm-1",
        navigationPending: false,
        pendingHref: null,
        push: vi.fn(),
        pushImmediate: vi.fn(),
        replace: vi.fn(),
        resolveAndPush: vi.fn(async () => true),
        cancelPendingNavigation: vi.fn(),
      },
      ownerDeleteRouteScope: undefined,
    })
    const tree = (breakpoint: Breakpoint) => React.createElement(
      CommunityRouteContext.Provider,
      { value: makeFrame(breakpoint) },
      React.createElement(DmRoute, { dmId: "th-gdm-1" }),
    )

    const view = renderCommunity(tree("desktop"))
    const initialSurface = screen.getByTestId("group-dm-thread-surface")
    expect(mocks.threadMountCount).toBe(1)
    expect(screen.queryByTestId("dm-backdrop-gdm-1")).toBeNull()

    mocks.breakpoint = "mobile"
    view.rerender(tree("mobile"))
    expect(screen.getByTestId("group-dm-thread-surface")).toBe(initialSurface)
    expect(initialSurface.isConnected).toBe(true)
    expect(mocks.threadMountCount).toBe(1)
    expect(screen.getByTestId("dm-backdrop-gdm-1")).toBeInTheDocument()

    mocks.breakpoint = "desktop"
    view.rerender(tree("desktop"))
    expect(screen.getByTestId("group-dm-thread-surface")).toBe(initialSurface)
    expect(initialSurface.isConnected).toBe(true)
    expect(mocks.threadMountCount).toBe(1)
    expect(screen.queryByTestId("dm-backdrop-gdm-1")).toBeNull()
    view.unmount()
  })
})
