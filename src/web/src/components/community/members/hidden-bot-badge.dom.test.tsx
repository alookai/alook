import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CurrentUserProvider } from "@/contexts/community/current-user"
import type { Member } from "@/lib/community/models/people"

vi.mock("@tanstack/react-virtual", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-virtual")>()
  return {
    ...actual,
    useVirtualizer: ({
      count,
      estimateSize,
    }: {
      count: number
      estimateSize: (index: number) => number
    }) => ({
      getTotalSize: () => count * estimateSize(0),
      getVirtualItems: () =>
        Array.from({ length: count }, (_, index) => ({
          index,
          key: index,
          start: index * estimateSize(index),
          size: estimateSize(index),
        })),
      measureElement: () => {},
      containerRef: () => {},
    }),
  }
})

import { HiddenBotBadge } from "./hidden-bot-badge"
import { MemberList } from "./member-list"
import { AddMemberRow, AddMembersDialog } from "./add-members-dialog"
import { SettingsMembers } from "../settings/server-settings"
import { MentionRow } from "../messages/composer/composer-suggestion-popups"

const VIEWER_USER = {
  id: "u-gus",
  email: "gus@example.com",
  name: "Gus",
  discriminator: "1813",
  avatar: "G",
  avatarVersion: 1,
}

const SAMPLE_MEMBERS: Member[] = [
  {
    id: "m-gus",
    userId: "u-gus",
    name: "Gus",
    discriminator: "1813",
    avatar: "G",
    avatarVersion: 0,
    role: "owner",
    status: "online",
    sub: "",
    kind: "human",
  },
  {
    id: "m-maya",
    userId: "u-maya",
    name: "Maya",
    discriminator: "4420",
    avatar: "M",
    avatarVersion: 0,
    role: "member",
    status: "online",
    sub: "",
    kind: "human",
  },
  {
    id: "m-alli",
    userId: "u-alli",
    name: "Alli",
    discriminator: "6011",
    avatar: "A",
    avatarVersion: 0,
    role: "member",
    status: "online",
    sub: "",
    statusEmoji: "🦥",
    statusText: "Chillin'",
    kind: "human",
  },
]

describe("HiddenBotBadge & server member surfaces", () => {
  it("renders a non-button Hidden badge with an Alook Tooltip and no native title attribute", async () => {
    const view = render(<HiddenBotBadge userId="u-alli" />)
    const badge = view.container.querySelector(`[data-testid="${tid.hiddenBotBadge("u-alli")}"]`)
    expect(badge).not.toBeNull()
    expect(badge?.tagName).toBe("SPAN")
    expect(badge?.textContent).toContain("Hidden")
    expect(badge?.getAttribute("title")).toBeNull()

    fireEvent.pointerEnter(badge!)
    fireEvent.mouseEnter(badge!)
    fireEvent.focus(badge!)

    await waitFor(() => {
      const tooltip = document.body.querySelector('[data-slot="tooltip-content"]')
      expect(tooltip?.textContent).toBe("Shown as a normal member here. Only you can see it's a bot.")
    })
  })

  it("MemberList shows Hidden badge only for owner hidden bots and zero markers for non-owners", async () => {
    const { client, registry } = await createCommunityQueryOwner("u-gus", {
      defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
    })

    const ownerView = render(
      <CommunityTestProvider client={client} registry={registry} retainOwner>
        <CurrentUserProvider initialUser={VIEWER_USER}>
          <MemberList
            scopeId="hidden-owner-test"
            members={SAMPLE_MEMBERS}
            myRole="owner"
            currentUserId="u-gus"
            hiddenBotIds={new Set(["u-alli"])}
          />
        </CurrentUserProvider>
      </CommunityTestProvider>,
    )

    expect(ownerView.container.querySelector(`[data-testid="${tid.hiddenBotBadge("u-alli")}"]`)).not.toBeNull()
    expect(ownerView.container.querySelector(`[data-testid="${tid.hiddenBotBadge("u-maya")}"]`)).toBeNull()
    expect(ownerView.container.querySelector(`[data-testid="${tid.hiddenBotBadge("u-gus")}"]`)).toBeNull()
    ownerView.unmount()

    const nonOwnerView = render(
      <CommunityTestProvider client={client} registry={registry} retainOwner>
        <CurrentUserProvider initialUser={VIEWER_USER}>
          <MemberList
            scopeId="hidden-non-owner-test"
            members={SAMPLE_MEMBERS}
            myRole="member"
            currentUserId="u-maya"
          />
        </CurrentUserProvider>
      </CommunityTestProvider>,
    )

    expect(nonOwnerView.container.querySelector('[data-testid^="community-hidden-bot-badge-"]')).toBeNull()
    nonOwnerView.unmount()
  })

  it("tapping HiddenBotBadge inside MemberList opens the explanation tooltip without opening ProfileCard, and dismisses cleanly", async () => {
    const { client, registry } = await createCommunityQueryOwner("u-gus", {
      defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
    })
    const onOpenProfile = vi.fn()

    const view = render(
      <CommunityTestProvider client={client} registry={registry} retainOwner>
        <CurrentUserProvider initialUser={VIEWER_USER}>
          <MemberList
            scopeId="hidden-mobile-tap-test"
            members={SAMPLE_MEMBERS}
            myRole="owner"
            currentUserId="u-gus"
            hiddenBotIds={new Set(["u-alli"])}
            onOpenProfile={onOpenProfile}
          />
        </CurrentUserProvider>
      </CommunityTestProvider>,
    )

    const badge = view.container.querySelector(`[data-testid="${tid.hiddenBotBadge("u-alli")}"]`)
    const row = view.container.querySelector(`[data-testid="${tid.memberRow("u-alli")}"]`)
    expect(badge).not.toBeNull()
    expect(row).not.toBeNull()

    fireEvent.pointerDown(badge!, { pointerType: "touch" })
    fireEvent.pointerUp(badge!, { pointerType: "touch" })
    fireEvent.click(badge!)

    await waitFor(() => {
      const tooltip = document.body.querySelector('[data-slot="tooltip-content"]')
      expect(tooltip?.textContent).toBe("Shown as a normal member here. Only you can see it's a bot.")
      expect(tooltip?.getAttribute("data-touch-allowed")).toBe("true")
    })
    expect(onOpenProfile).not.toHaveBeenCalled()

    fireEvent.pointerDown(badge!, { pointerType: "touch" })
    fireEvent.pointerUp(badge!, { pointerType: "touch" })
    fireEvent.click(badge!)

    await waitFor(() => {
      expect(document.body.querySelector('[data-slot="tooltip-content"]')).toBeNull()
    })
    expect(onOpenProfile).not.toHaveBeenCalled()

    fireEvent.pointerDown(badge!, { pointerType: "touch" })
    fireEvent.pointerUp(badge!, { pointerType: "touch" })
    fireEvent.click(badge!)

    await waitFor(() => {
      expect(document.body.querySelector('[data-slot="tooltip-content"]')).not.toBeNull()
    })

    fireEvent.pointerDown(document.body, { pointerType: "mouse" })
    await waitFor(() => {
      expect(document.body.querySelector('[data-slot="tooltip-content"]')).toBeNull()
    })

    fireEvent.click(badge!)
    await waitFor(() => {
      expect(document.body.querySelector('[data-slot="tooltip-content"]')).not.toBeNull()
    })
    fireEvent.keyDown(document, { key: "Escape" })
    await waitFor(() => {
      expect(document.body.querySelector('[data-slot="tooltip-content"]')).toBeNull()
    })

    fireEvent.click(row!)
    expect(onOpenProfile).toHaveBeenCalledTimes(1)
    expect(onOpenProfile.mock.calls[0]?.[0]).toBe("Alli")
    expect(onOpenProfile.mock.calls[0]?.[3]).toBe("u-alli")

    view.unmount()
  })

  it("Server Settings Members renders Hidden badge strictly for hiddenBotIds", () => {
    const ownerView = render(
      <SettingsMembers
        members={SAMPLE_MEMBERS}
        known
        myRole="owner"
        currentUserId="u-gus"
        hiddenBotIds={new Set(["u-alli"])}
      />,
    )
    expect(ownerView.container.querySelector(`[data-testid="${tid.hiddenBotBadge("u-alli")}"]`)).not.toBeNull()
    expect(ownerView.container.querySelector(`[data-testid="${tid.hiddenBotBadge("u-maya")}"]`)).toBeNull()
    ownerView.unmount()

    const nonOwnerView = render(
      <SettingsMembers
        members={SAMPLE_MEMBERS}
        known
        myRole="admin"
        currentUserId="u-maya"
      />,
    )
    expect(nonOwnerView.container.querySelector('[data-testid^="community-hidden-bot-badge-"]')).toBeNull()
    nonOwnerView.unmount()
  })

  it("AddMemberRow renders Hidden badge only when isHiddenOwnBot is true, while MentionRow never renders it", () => {
    const addOwner = render(
      <AddMemberRow
        candidate={{ userId: "u-alli", name: "Alli", avatar: "A" }}
        adding={false}
        isHiddenOwnBot
        onAdd={vi.fn()}
      />,
    )
    expect(addOwner.container.querySelector(`[data-testid="${tid.hiddenBotBadge("u-alli")}"]`)).not.toBeNull()
    addOwner.unmount()

    const addOther = render(
      <AddMemberRow
        candidate={{ userId: "u-alli", name: "Alli", avatar: "A" }}
        adding={false}
        onAdd={vi.fn()}
      />,
    )
    expect(addOther.container.querySelector('[data-testid^="community-hidden-bot-badge-"]')).toBeNull()
    addOther.unmount()

    const mentionView = render(
      <MentionRow
        item={{
          kind: "member",
          id: "m-alli",
          userId: "u-alli",
          label: "Alli#6011",
          name: "Alli",
          discriminator: "6011",
          avatar: "A",
          status: "online",
        }}
        selected={false}
        showMembersHeader={false}
        onSelect={vi.fn()}
      />,
    )
    expect(mentionView.container.querySelector('[data-testid^="community-hidden-bot-badge-"]')).toBeNull()
    mentionView.unmount()
  })

  it("uses Group DM tooltip copy on HiddenBotBadge, MemberList, and AddMembersDialog", async () => {
    const standalone = render(<HiddenBotBadge userId="u-bot-own" scope="group" />)
    const standaloneBadge = standalone.container.querySelector(
      `[data-testid="${tid.hiddenBotBadge("u-bot-own")}"]`,
    )!
    fireEvent.pointerEnter(standaloneBadge)
    fireEvent.mouseEnter(standaloneBadge)
    fireEvent.focus(standaloneBadge)
    await waitFor(() => {
      const tooltip = document.body.querySelector('[data-slot="tooltip-content"]')
      expect(tooltip?.textContent).toBe("Shown as a normal member to people who aren't your friends. Only you can see it's a bot.")
    })
    standalone.unmount()

    const { client, registry } = await createCommunityQueryOwner("u-gus", {
      defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
    })
    const onOpenProfile = vi.fn()
    const groupMembers: Member[] = [
      ...SAMPLE_MEMBERS.slice(0, 2),
      {
        id: "m-own-bot",
        userId: "u-bot-own",
        name: "Helper",
        discriminator: "6011",
        avatar: "H",
        avatarVersion: 0,
        role: "member",
        status: "online",
        sub: "",
        kind: "bot",
      },
      {
        id: "m-friend-bot",
        userId: "u-bot-friend",
        name: "FriendBot",
        discriminator: "7022",
        avatar: "F",
        avatarVersion: 0,
        role: "member",
        status: "online",
        sub: "",
        kind: "bot",
      },
    ]

    const listView = render(
      <CommunityTestProvider client={client} registry={registry} retainOwner>
        <CurrentUserProvider initialUser={VIEWER_USER}>
          <MemberList
            scopeId="group-dm:grp_1"
            members={groupMembers}
            currentUserId="u-gus"
            hiddenBotIds={new Set(["u-bot-own"])}
            hiddenBotScope="group"
            onOpenProfile={onOpenProfile}
          />
        </CurrentUserProvider>
      </CommunityTestProvider>,
    )

    const ownBadge = listView.container.querySelector(
      `[data-testid="${tid.hiddenBotBadge("u-bot-own")}"]`,
    )!
    expect(ownBadge).not.toBeNull()
    expect(listView.container.querySelector(`[data-testid="${tid.hiddenBotBadge("u-bot-friend")}"]`)).toBeNull()
    const friendRow = listView.container.querySelector(`[data-testid="${tid.memberRow("u-bot-friend")}"]`)
    expect(friendRow?.textContent).toContain("Bot")
    expect(listView.container.querySelector(`[data-testid="${tid.hiddenBotBadge("u-maya")}"]`)).toBeNull()
    expect(listView.container.querySelector(`[data-testid="${tid.hiddenBotBadge("u-gus")}"]`)).toBeNull()

    fireEvent.pointerDown(ownBadge, { pointerType: "touch" })
    fireEvent.pointerUp(ownBadge, { pointerType: "touch" })
    fireEvent.click(ownBadge)
    await waitFor(() => {
      const tooltip = document.body.querySelector('[data-slot="tooltip-content"]')
      expect(tooltip?.textContent).toBe("Shown as a normal member to people who aren't your friends. Only you can see it's a bot.")
      expect(tooltip?.getAttribute("data-touch-allowed")).toBe("true")
    })
    expect(onOpenProfile).not.toHaveBeenCalled()
    listView.unmount()

    const addDialog = render(
      <CommunityTestProvider client={client} registry={registry} retainOwner>
        <AddMembersDialog
          scopeId="group-dm:grp_1:notify"
          title="Add participants"
          subtitle="Added people are notified."
          candidates={[{ userId: "u-bot-own", name: "Helper", avatar: "H" }]}
          hiddenBotIds={new Set(["u-bot-own"])}
          hiddenBotScope="group"
          queryState={{
            resolved: true,
            actionable: true,
            loading: false,
            error: false,
            retrying: false,
            retry: vi.fn(),
          }}
          onAdd={vi.fn()}
          onClose={vi.fn()}
        />
      </CommunityTestProvider>,
    )
    const addBadge = document.body.querySelector(
      `[data-testid="${tid.hiddenBotBadge("u-bot-own")}"]`,
    )!
    fireEvent.click(addBadge)
    await waitFor(() => {
      const tooltip = document.body.querySelector('[data-slot="tooltip-content"]')
      expect(tooltip?.textContent).toBe("Shown as a normal member to people who aren't your friends. Only you can see it's a bot.")
    })
    addDialog.unmount()
  })
})
