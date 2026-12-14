import { describe, expect, it, vi } from "vitest"
import { render } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { TooltipProvider } from "@/components/ui/tooltip"
import { tid } from "@/lib/community/testids"
import { ServerRail } from "./server-rail"

describe("ServerRail Home DM unread badge", () => {
  async function renderRail(props: {
    view: "dm" | "server" | "threads"
    homeUnread?: boolean
    homeUnreadCount?: number
  }) {
    const { client, registry } = await createCommunityQueryOwner("viewer", {
      defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
    })
    return render(
      <CommunityTestProvider client={client} registry={registry} retainOwner>
        <TooltipProvider>
          <ServerRail
            servers={[{ id: "s1", name: "Alpha", initial: "A", icon: null, active: props.view === "server", unread: false, mentions: 0 }]}
            folders={[]}
            view={props.view}
            activeServerId={props.view === "server" ? "s1" : ""}
            homeUnread={props.homeUnread}
            homeUnreadCount={props.homeUnreadCount}
            onHome={vi.fn()}
            onServerNavigate={vi.fn()}
          />
        </TooltipProvider>
      </CommunityTestProvider>,
    )
  }

  it("omits Home badge and keeps idle indicator when unread count is 0", async () => {
    const view = await renderRail({ view: "server", homeUnread: false, homeUnreadCount: 0 })
    expect(view.queryByTestId(tid.homeRailUnreadBadge)).toBeNull()
    expect(view.getByTestId(tid.homeButton)).toHaveAttribute("aria-label", "Home")
    expect(view.getByTestId(tid.homeRailIndicator)).toHaveAttribute("data-idle", "true")
  })

  it("renders unread badge, indicator pill, and active-tab box for 1..99 unreads when inactive", async () => {
    const view = await renderRail({ view: "server", homeUnread: true, homeUnreadCount: 5 })
    const badge = view.getByTestId(tid.homeRailUnreadBadge)
    expect(badge).toBeInTheDocument()
    expect(badge).toHaveClass("bg-primary", "ring-(--app-frame)")
    expect(view.getByTestId(tid.homeButton)).toHaveAttribute("aria-label", "Home, 5 unread")
    expect(view.getByTestId(tid.homeRailIndicator)).toHaveClass("h-2.5")
    const box = view.container.querySelector('[data-rail-active-tab-box]')
    expect(box).toHaveClass("size-10")
  })

  it("caps display at 99+ and stays visible with active-tab ring when Home is active", async () => {
    const view = await renderRail({ view: "dm", homeUnread: true, homeUnreadCount: 142 })
    const badge = view.getByTestId(tid.homeRailUnreadBadge)
    expect(badge.textContent).toBe("99+")
    expect(badge).toHaveClass("ring-(--shell-active-sidebar-bg,var(--sidebar))")
    expect(view.getByTestId(tid.homeButton)).toHaveAttribute("aria-label", "Home, 99+ unread")
    expect(view.getByTestId(tid.homeRailIndicator)).toHaveAttribute("data-active", "true")
  })
})
