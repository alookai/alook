import dmSidebarSource from "../channels/dm/dm-sidebar.tsx?raw"
import channelSidebarSource from "../channels/sidebar/channel-sidebar.tsx?raw"
import friendsPageSource from "../social/friends-page.tsx?raw"
import friendsSkeletonSource from "../social/friends-page-skeleton.tsx?raw"
import botListViewSource from "../bots/bot-list-view.tsx?raw"
import machineListSource from "../machines/machine-list.tsx?raw"
import botPrivacyPanelShellSource from "../bots/bot-privacy-panel-shell.tsx?raw"
import serverRailSource from "./rail/server-rail.tsx?raw"
import communityPreviewCss from "../../../app/community-preview.css?raw"
import memberListSource from "../members/member-list.tsx?raw"
import { describe, expect, it } from "vitest"

describe("Community scrollable list edge fade contract", () => {
  it.each([
    ["DM list", dmSidebarSource],
    ["Friends list", friendsPageSource],
    ["Friends skeleton", friendsSkeletonSource],
    ["My Bots list", botListViewSource],
    ["Machines list", machineListSource],
    ["Privacy panel", botPrivacyPanelShellSource],
    ["Channel sidebar", channelSidebarSource],
    ["Member list", memberListSource],
  ])("applies vertical scroll fade to %s", (_label, source) => {
    expect(source).toContain("scroll-fade-y scroll-fade-4")
  })

  it("applies non-scrolling overflow-driven vertical scroll fade to Server rail", () => {
    expect(serverRailSource).toContain('data-slot="community-server-rail-fade-layer"')
    expect(serverRailSource).not.toContain("scroll-fade-y")
    expect(communityPreviewCss).toContain('[data-slot="community-server-rail-viewport"][data-overflow-y-start] > [data-slot="community-server-rail-fade-layer"]')
    expect(communityPreviewCss).toContain('[data-slot="community-server-rail-viewport"][data-overflow-y-end] > [data-slot="community-server-rail-fade-layer"]')
  })
})
