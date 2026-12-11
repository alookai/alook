import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ReactNode } from "react"
import { act, render, renderHook, waitFor } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { dmListRowFixture } from "@/test/community-resource-fixtures"
import { apiFetch } from "@/lib/api/client"
import { CommunityShellLayout } from "../community-shell-layout"
import {
  COMMUNITY_USER_BAR_BASE_HEIGHT,
  COMMUNITY_USER_BAR_PINNED_DM_COLLAPSED_HEIGHT,
  COMMUNITY_USER_BAR_PINNED_DM_EXPANDED_HEIGHT,
  userBarClearanceHeight,
} from "../shell-frame-geometry"
import {
  USER_BAR_PINNED_DM_STORAGE_KEY,
  readPinnedDmSnapState,
  selectPinnedDmDockItems,
  useShellPinnedDmsController,
  writePinnedDmSnapState,
} from "./use-shell-pinned-dms-controller"
import type { DM } from "@/lib/community/models/people"

vi.mock("@/lib/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api/client")>()
  return {
    ...actual,
    apiFetch: vi.fn(async () => ({ conversations: [] })),
  }
})

vi.mock("react-resizable-panels", () => ({
  useDefaultLayout: () => ({
    defaultLayout: undefined,
    onLayoutChanged: vi.fn(),
  }),
}))

vi.mock("@/components/ui/resizable", () => ({
  ResizablePanelGroup: ({ children }: { children?: ReactNode }) => <div data-slot="resizable-panel-group">{children}</div>,
  ResizablePanel: ({ children, id, style, className }: { children?: ReactNode; id?: string; style?: React.CSSProperties; className?: string }) => (
    <div data-slot="resizable-panel" data-testid={id} style={style} className={className}>{children}</div>
  ),
  ResizableHandle: () => <div data-slot="resizable-handle" />,
}))

vi.mock("@/hooks/use-hydrated-client", () => ({
  useHydratedClient: () => true,
}))

function makeDm(overrides: Partial<DM> & { id: string; name: string }): DM {
  return {
    userId: `u-${overrides.id}`,
    discriminator: "0001",
    avatar: overrides.name.slice(0, 1).toUpperCase(),
    avatarVersion: 1,
    status: "online",
    preview: "hello",
    unread: false,
    ...overrides,
  }
}

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
})

describe("useShellPinnedDmsController & clearance geometry", () => {
  it("orders pinned DMs by pinnedAt DESC and suppresses unread/presence appropriately", () => {
    const dms: DM[] = [
      makeDm({ id: "dm-unpinned", name: "Unpinned", pinnedAt: null, unread: true }),
      makeDm({
        id: "dm-older-pin",
        name: "Older Pin",
        pinnedAt: "2026-12-10T10:00:00.000Z",
        activityAt: "2026-12-11T12:00:00.000Z",
        unread: true,
        status: "online",
      }),
      makeDm({
        id: "dm-newest-pin",
        name: "Newest Pin",
        pinnedAt: "2026-12-11T09:00:00.000Z",
        activityAt: "2026-12-10T09:00:00.000Z",
        unread: true,
        status: "offline",
      }),
      makeDm({
        id: "dm-blocked",
        name: "Blocked",
        userId: "u-blocked",
        pinnedAt: "2026-12-09T08:00:00.000Z",
        unread: true,
        status: "online",
      }),
      makeDm({
        id: "grp-team",
        kind: "group_dm",
        name: "Team",
        userId: "",
        pinnedAt: "2026-12-11T08:00:00.000Z",
        unread: true,
        memberPreviews: [
          { id: "u1", name: "One", avatar: "O", avatarVersion: 1 },
          { id: "u2", name: "Two", avatar: "T", avatarVersion: 1 },
        ],
      }),
    ]

    const items = selectPinnedDmDockItems(dms, "dm-newest-pin", new Set(["u-blocked"]))
    expect(items.map((item) => item.id)).toEqual([
      "dm-newest-pin",
      "grp-team",
      "dm-older-pin",
      "dm-blocked",
    ])
    // Active DM suppresses unread dot.
    expect(items[0]).toMatchObject({ active: true, unread: false, presence: "offline" })
    // Group DM preserves unread dot and omits 1:1 presence.
    expect(items[1]).toMatchObject({ kind: "group_dm", active: false, unread: true, presence: undefined })
    // Unread non-active 1:1 DM shows both unread dot and presence.
    expect(items[2]).toMatchObject({ active: false, unread: true, presence: "online" })
    // Blocked 1:1 DM suppresses both unread dot and presence.
    expect(items[3]).toMatchObject({ active: false, unread: false, presence: undefined })
  })

  it("persists expanded / collapsed snap state in localStorage across mounts", async () => {
    expect(readPinnedDmSnapState()).toBe("expanded")
    localStorage.setItem(USER_BAR_PINNED_DM_STORAGE_KEY, "invalid")
    expect(readPinnedDmSnapState()).toBe("expanded")

    const { client, registry } = await createCommunityQueryOwner("viewer")
    vi.mocked(apiFetch).mockResolvedValueOnce({
      conversations: [
        dmListRowFixture({
          id: "dm-1",
          userId: "peer-1",
          name: "Maya",
          discriminator: "1001",
          avatar: "M",
          avatarVersion: 1,
          status: "online",
          preview: "hello",
          activityAt: "2026-12-11T05:00:00.000Z",
          pinnedAt: "2026-12-11T06:00:00.000Z",
          unread: true,
          lastUnreadSeq: 1,
        }, "viewer"),
      ],
    })

    const wrapper = ({ children }: { children: ReactNode }) => (
      <CommunityTestProvider client={client} registry={registry}>
        {children}
      </CommunityTestProvider>
    )

    const onPickDm = vi.fn()
    const first = renderHook(
      () => useShellPinnedDmsController({ activeDmId: null, onPickDm }),
      { wrapper },
    )

    await waitFor(() => expect(first.result.current.items).toHaveLength(1))
    expect(first.result.current.items[0]).toMatchObject({ id: "dm-1", name: "Maya" })
    expect(first.result.current.snapState).toBe("expanded")

    act(() => {
      first.result.current.setSnapState("collapsed")
    })
    expect(localStorage.getItem(USER_BAR_PINNED_DM_STORAGE_KEY)).toBe("collapsed")
    expect(first.result.current.snapState).toBe("collapsed")
    first.unmount()

    // Remounting preserves collapsed preference.
    const second = renderHook(
      () => useShellPinnedDmsController({ activeDmId: "dm-1", onPickDm }),
      { wrapper },
    )
    expect(second.result.current.snapState).toBe("collapsed")
    expect(second.result.current.items[0]?.active).toBe(true)

    act(() => {
      writePinnedDmSnapState("expanded")
    })
    expect(second.result.current.snapState).toBe("expanded")
    second.unmount()
  })

  it("computes clearance heights and propagates them to sidebar padding and underlay height", () => {
    expect(userBarClearanceHeight("hidden")).toBe(COMMUNITY_USER_BAR_BASE_HEIGHT)
    expect(userBarClearanceHeight("collapsed")).toBe(
      COMMUNITY_USER_BAR_BASE_HEIGHT + COMMUNITY_USER_BAR_PINNED_DM_COLLAPSED_HEIGHT,
    )
    expect(userBarClearanceHeight("expanded")).toBe(
      COMMUNITY_USER_BAR_BASE_HEIGHT + COMMUNITY_USER_BAR_PINNED_DM_EXPANDED_HEIGHT,
    )

    const view = render(
      <CommunityShellLayout
        breakpoint="desktop"
        surface="detail"
        rail={<div />}
        sidebar={<div>Sidebar</div>}
        main={<div>Main</div>}
        userBar={<div>UserBar</div>}
        userBarClearancePx={userBarClearanceHeight("expanded")}
      />,
    )

    const sidebar = view.getByTestId("sidebar")
    const underlay = view.container.querySelector<HTMLElement>('[data-slot="community-user-bar-underlay"]')
    expect(sidebar.style.paddingBottom).toBe("120px")
    expect(underlay?.style.height).toBe("120px")

    view.rerender(
      <CommunityShellLayout
        breakpoint="desktop"
        surface="detail"
        rail={<div />}
        sidebar={<div>Sidebar</div>}
        main={<div>Main</div>}
        userBar={<div>UserBar</div>}
        userBarClearancePx={userBarClearanceHeight("collapsed")}
      />,
    )
    expect(sidebar.style.paddingBottom).toBe("78px")
    expect(underlay?.style.height).toBe("78px")
  })
})
