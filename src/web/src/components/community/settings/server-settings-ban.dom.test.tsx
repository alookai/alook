import React from "react"
import { describe, expect, it, vi } from "vitest"
import userEvent from "@testing-library/user-event"
import { screen } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import { tid } from "@/lib/community/testids"

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count, estimateSize }: { count: number; estimateSize: () => number }) => {
    const size = estimateSize()
    return {
      getTotalSize: () => count * size,
      getVirtualItems: () =>
        Array.from({ length: count }, (_, index) => ({
          index,
          key: index,
          start: index * size,
          size,
        })),
      measureElement: () => {},
      containerRef: () => {},
    }
  },
}))

import { SettingsMembers } from "./server-settings"

describe("SettingsMembers Ban / Unban UI", () => {
  const members = [
    { id: "mem_owner", userId: "u_owner", name: "Alice", discriminator: "0001", avatarVersion: 0, role: "owner" as const, status: "online" as const, avatar: "A", sub: "" },
    { id: "mem_bob", userId: "u_bob", name: "Bob", discriminator: "0002", avatarVersion: 0, role: "member" as const, status: "online" as const, avatar: "B", sub: "" },
  ]

  const bans = [
    {
      userId: "u_troll",
      name: "Troll",
      discriminator: "4242",
      avatar: "T",
      avatarVersion: 0,
      isBot: false,
      reason: "Spam links",
      bannedBy: "u_owner",
      bannedByName: "Alice",
      createdAt: new Date().toISOString(),
    },
  ]

  it("lets owner ban a member with optional reason and unban from the Banned tab", async () => {
    const user = userEvent.setup()
    const onBanMember = vi.fn()
    const onUnbanMember = vi.fn()
    const onKickMember = vi.fn()

    renderCommunity(
      <SettingsMembers
        known
        members={members}
        currentUserId="u_owner"
        myRole="owner"
        onKickMember={onKickMember}
        onBanMember={onBanMember}
        onUnbanMember={onUnbanMember}
        bans={bans}
      />,
    )

    // Both Active and Banned tabs render with ban count badge (avoiding nested tabpanel "Members" collision).
    const activeTab = screen.getByTestId(tid.serverMembersTab)
    expect(activeTab.textContent).toBe("Active")
    const membersTabList = activeTab.closest('[role="tablist"]')!
    expect(membersTabList).not.toHaveClass("w-full")
    expect(membersTabList).not.toHaveClass("grid-cols-2")
    expect(membersTabList.closest('[data-slot="tabs-list-scroll"]')).not.toBeNull()
    expect(screen.queryByRole("tabpanel", { name: "Members" })).toBeNull()
    const bansTab = screen.getByTestId(tid.serverBansTab)
    expect(bansTab.textContent).toContain("Banned")
    expect(bansTab.textContent).toContain("1")

    // Open member actions dropdown for Bob and choose Ban from server.
    await user.click(screen.getByTestId(tid.serverMemberActions("u_bob")))
    await user.click(await screen.findByTestId(tid.serverMemberBan("u_bob")))

    const reasonInput = await screen.findByTestId(tid.serverBanReasonInput)
    await user.type(reasonInput, "  Abuse  ")
    await user.click(screen.getByTestId(tid.serverBanConfirm))

    expect(onBanMember).toHaveBeenCalledWith("mem_bob", "u_bob", "Abuse")

    // Switch to Banned tab and unban Troll.
    await user.click(bansTab)
    const banRow = await screen.findByTestId(tid.serverBanRow("u_troll"))
    expect(banRow.textContent).toContain("Troll")
    expect(banRow.textContent).toContain("#4242")
    expect(banRow.textContent).toContain("Spam links")

    await user.click(screen.getByTestId(tid.serverUnbanButton("u_troll")))
    await user.click(await screen.findByRole("button", { name: "Unban" }))
    expect(onUnbanMember).toHaveBeenCalledWith("u_troll")
  })

  it("hides Banned tab and member actions for regular members", () => {
    renderCommunity(
      <SettingsMembers
        known
        members={members}
        currentUserId="u_bob"
        myRole="member"
        bans={bans}
      />,
    )

    expect(screen.queryByTestId(tid.serverBansTab)).toBeNull()
    expect(screen.queryByTestId(tid.serverMemberActions("u_owner"))).toBeNull()
  })

  it("shows contracted error copy and Retry when banned users fail to load", async () => {
    const user = userEvent.setup()
    const onRetryBans = vi.fn()

    renderCommunity(
      <SettingsMembers
        known
        members={members}
        currentUserId="u_owner"
        myRole="owner"
        onBanMember={vi.fn()}
        bans={[]}
        bansFailed
        bansError={new Error("raw bans error")}
        onRetryBans={onRetryBans}
      />,
    )

    await user.click(screen.getByTestId(tid.serverBansTab))
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load banned users.")
    await user.click(screen.getByRole("button", { name: "Retry" }))
    expect(onRetryBans).toHaveBeenCalledOnce()
  })

  it("renders a Bot badge on banned bot rows and loading-more skeletons when paging members", async () => {
    const user = userEvent.setup()
    renderCommunity(
      <SettingsMembers
        known
        members={members}
        hasMore
        loadingMore
        currentUserId="u_owner"
        myRole="owner"
        onBanMember={vi.fn()}
        bans={[
          ...bans,
          {
            userId: "u_spam_bot",
            name: "SpamBot",
            discriminator: "9000",
            avatar: "S",
            avatarVersion: 0,
            isBot: true,
            reason: null,
            bannedBy: "u_owner",
            bannedByName: "Alice",
            createdAt: new Date().toISOString(),
          },
        ]}
      />,
    )

    expect(screen.getByRole("status", { name: "Loading more members" })).toBeInTheDocument()
    await user.click(screen.getByTestId(tid.serverBansTab))
    const botRow = await screen.findByTestId(tid.serverBanRow("u_spam_bot"))
    expect(botRow.textContent).toContain("Bot")
  })

  it("shows localized member search matches count when filtering members", async () => {
    const user = userEvent.setup()
    renderCommunity(
      <SettingsMembers
        known
        members={members}
        currentUserId="u_owner"
        myRole="owner"
        onSearch={vi.fn()}
      />,
    )
    const search = screen.getByPlaceholderText("Search members")
    await user.type(search, "Bob")
    expect(screen.getByText("2 matching members")).toBeInTheDocument()
  })
})
