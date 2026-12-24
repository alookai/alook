import React from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { ApplicationOwnerProvider, createApplicationOwner } from "@/lib/application-owner"
import { InboxPopover } from "./community-inbox-popover"
import type { InboxTodo, Marked, Mention, UnreadDm, UnreadServer } from "@/lib/community/models/inbox"
import { buildDecisionCardEmbed, DecisionCardInputSchema } from "@alook/shared"
import { tid } from "@/lib/community/testids"
import { ApiError } from "@/lib/errors"
import type { CommunityProfile } from "@/lib/community/models/people"

vi.mock("next/link", async () => ({ default: (await import("@/test/community-link-mock")).CommunityLinkMock }))

const mocks = vi.hoisted(() => ({
  tabs: vi.fn(),
  profiles: new Map<string, CommunityProfile>(),
  categories: new Map<string, { name: string }>(),
  channels: new Map<string, { name: string; type: "forum"; categoryId: string }>(),
  dms: [] as Array<{ id: string; userId: string; name: string; discriminator?: string; avatar: string }>,
}))

vi.mock("@/lib/community-db/projections", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/community-db/projections")>(),
  useCanonicalProfilesByUserId: () => mocks.profiles,
  useCanonicalIdentitiesByUserId: () => mocks.profiles,
  useCanonicalCommunityProfile: (id: string | undefined) => id ? mocks.profiles.get(id) : undefined,
  useCanonicalCommunityIdentity: (id: string | undefined) => id ? mocks.profiles.get(id) : undefined,
  useCanonicalCategoriesById: () => mocks.categories,
  useCanonicalChannelsById: () => mocks.channels,
  useChannelsByIds: () => mocks.channels,
  useDmProjection: () => mocks.dms,
}))

beforeEach(() => {
  mocks.profiles.clear()
  mocks.categories.clear()
  mocks.channels.clear()
  mocks.dms.length = 0
})

function renderInboxMessages(element: React.ReactElement) {
  return render(React.createElement(QueryClientProvider, { client: new QueryClient() }, element))
}

type InboxPopoverProps = React.ComponentProps<typeof InboxPopover>

function popoverProps(overrides: Partial<InboxPopoverProps> = {}): InboxPopoverProps {
  return {
    unreads: [],
    unreadDms: [],
    mentions: [],
    marked: [],
    hasProjectedUnreads: false,
    hasProjectedMentions: false,
    ...overrides,
  }
}

function popoverEl(overrides: Partial<InboxPopoverProps> = {}) {
  return React.createElement(InboxPopover, popoverProps(overrides))
}

function renderPopover(overrides: Partial<InboxPopoverProps> = {}) {
  return render(popoverEl(overrides))
}

function renderPopoverWithQuery(overrides: Partial<InboxPopoverProps> = {}) {
  return renderInboxMessages(popoverEl(overrides))
}

async function withMatchMedia<T>(matcher: (query: string) => boolean, run: () => Promise<T> | T): Promise<T> {
  const originalMatchMedia = window.matchMedia
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: matcher(query),
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }))
  try {
    return await run()
  } finally {
    window.matchMedia = originalMatchMedia
  }
}

function makeUnreadDm(overrides: Partial<UnreadDm> & Pick<UnreadDm, "channelId">): UnreadDm {
  return {
    otherUserId: "u_peer",
    otherUserName: "Peer",
    otherUserDiscriminator: "0001",
    otherUserAvatar: "P",
    otherUserAvatarVersion: 0,
    lastMessageAt: "2026-11-23T03:00:00.000Z",
    ...overrides,
  }
}

function makeTextServer(
  channel: Partial<UnreadServer["channels"][number]> & { channelId: string; channelName?: string },
  server: { serverId?: string; serverName?: string } = {},
): UnreadServer {
  return {
    serverId: server.serverId ?? "s1",
    serverName: server.serverName ?? "Alook",
    channels: [{
      channelName: "gus-uiux",
      type: "text",
      lastMessageAt: "2026-11-23T03:00:00.000Z",
      lastUnreadSeq: 2,
      unreadCount: 1,
      mentionCount: 1,
      hasDirectUnread: true,
      children: [],
      ...channel,
    }],
  }
}

function makeDecisionCard(
  summary: string,
  question: string,
  options: Array<{ id: string; label: string; recommended?: boolean }>,
  assignees: Array<{ userId: string; handle: string }> = [{ userId: "u_gus", handle: "gus#1813" }],
  extra: { id?: string; multiSelect?: boolean; allowOther?: boolean } = {},
) {
  return buildDecisionCardEmbed(
    DecisionCardInputSchema.parse({
      summary,
      questions: [{
        id: extra.id ?? "q1",
        question,
        ...(extra.multiSelect !== undefined ? { multiSelect: extra.multiSelect } : {}),
        ...(extra.allowOther !== undefined ? { allowOther: extra.allowOther } : {}),
        options,
      }],
    }),
    assignees,
  )
}

function makeInboxTodo(
  overrides: Partial<Omit<InboxTodo, "m">> & {
    messageId: string
    summary: string
    decisionCard: NonNullable<InboxTodo["m"]["decisionCard"]>
    m?: Partial<InboxTodo["m"]>
  },
): InboxTodo {
  const { messageId, summary, decisionCard, m, ...rest } = overrides
  const createdAt = rest.createdAt ?? "2026-11-23T03:50:00.000Z"
  return {
    id: `question:${messageId}`,
    messageId,
    channelId: `ch_${messageId}`,
    serverId: "srv_1",
    server: "Alook",
    channel: "gus-uiux",
    parentChannelId: null,
    createdAt,
    ...rest,
    m: {
      id: messageId,
      type: "question",
      seq: 20,
      authorId: "bot_evan",
      authorName: "Evan You",
      createdAt,
      content: summary,
      decisionCard,
      ...m,
    },
  }
}

vi.mock("@/components/ui/tabs", () => ({
  Tabs: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) => {
    mocks.tabs(props)
    return React.createElement("tabs-root", null, children)
  },
  TabsList: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) => React.createElement("tabs-list", props, children),
  TabsTrigger: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) => React.createElement("tabs-trigger", props, children),
  TabsCount: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) => React.createElement("span", props, children),
  TabsContent: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) => React.createElement("tabs-content", props, children),
}))

const textOf = (node: Node): string => node.textContent ?? ""

describe("Inbox channel cards", () => {
  it("keeps two unread children in separate collapsed cards without an unread parent", () => {
    const unreads = unreadFixture()
    unreads[0]!.channels[0]!.hasDirectUnread = false
    const view = render(React.createElement(InboxPopover, {
      unreads, unreadDms: [], mentions: [], marked: [], hasProjectedUnreads: true, hasProjectedMentions: false,
      onOpenThread: vi.fn(),
    }))
    expect(view.container.querySelectorAll('[data-testid^="community-inbox-unread-card-"]')).toHaveLength(2)
    expect(view.queryByTestId("community-inbox-unread-card-f1")).toBeNull()
    expect(view.getByTestId(tid.inboxDeckDots)).toHaveAttribute("aria-label", "Unread card 1 of 2")
    for (const id of ["p1", "t1"]) {
      const card = view.getByTestId(`community-inbox-unread-card-${id}`)
      expect(card.textContent).toContain("Server")
      expect(card.textContent).toContain("Forum")
    }
    expect(view.container.querySelector('tabs-trigger[value="mentions"]')).toBeNull()
    expect(view.container.querySelector('tabs-trigger[value="marked"]')).not.toBeNull()
  })

  it("renders unread cards expanded in a swipeable deck and navigates cleanly without reading or navigating away", () => {
    const renderUnreadMessages = vi.fn(({ channelId }: { channelId: string }) => React.createElement("div", null, `unread ${channelId}`))
    const onMarkChannelRead = vi.fn()
    const onOpenThread = vi.fn()
    const unreads = unreadFixture()
    unreads[0]!.channels[0]!.children[1]!.unreadCount = 2
    const props = { unreads, unreadDms: [], mentions: [], marked: [], hasProjectedUnreads: true, hasProjectedMentions: false,
      renderUnreadMessages, onMarkChannelRead, onOpenThread }
    const view = render(React.createElement(InboxPopover, props))
    expect(view.getByTestId(tid.inboxDeckDots)).toHaveAttribute("aria-label", "Unread card 1 of 3")
    expect(view.getByText("unread f1")).toBeDefined()
    expect(view.getByText("unread p1")).toBeDefined()
    // Slot +2 (t1) is preview-only until navigated closer
    expect(view.queryByText("unread t1")).toBeNull()

    fireEvent.click(view.getByTestId(tid.inboxDeckNext))
    expect(view.getByTestId(tid.inboxDeckDots)).toHaveAttribute("aria-label", "Unread card 2 of 3")
    expect(view.getByText("unread t1")).toBeDefined()

    fireEvent.click(view.getByTestId(tid.inboxDeckNext))
    expect(view.getByTestId(tid.inboxDeckDots)).toHaveAttribute("aria-label", "Unread card 3 of 3")
    expect(view.getByLabelText("2 unread messages")).toHaveTextContent("2")

    const updated = structuredClone(unreads)
    updated[0]!.channels[0]!.children[1]!.unreadCount = 4
    view.rerender(React.createElement(InboxPopover, { ...props, unreads: updated }))
    expect(view.getByLabelText("4 unread messages")).toHaveTextContent("4")
    expect(onMarkChannelRead).not.toHaveBeenCalled()
    expect(onOpenThread).not.toHaveBeenCalled()
  })

  it("retries the selected channel's captured watermark without reading a later arrival", async () => {
    const unreads = unreadFixture()
    unreads[0]!.channels[0]!.children[0]!.lastUnreadSeq = 23
    const onMarkChannelRead = vi.fn().mockResolvedValue(undefined)
    const onOpenThread = vi.fn()
    const props = { unreads, unreadDms: [], mentions: [], marked: [], hasProjectedUnreads: true, hasProjectedMentions: false, onMarkChannelRead, onOpenThread }
    const view = render(React.createElement(InboxPopover, props))
    fireEvent.click(view.getByTestId(tid.inboxDeckNext))
    fireEvent.click(view.getByRole("button", { name: "Mark Full authoritative opener content read" }))
    expect(onMarkChannelRead).toHaveBeenCalledExactlyOnceWith("p1", 23)
    const pending = structuredClone(unreads)
    pending[0]!.channels[0]!.children.shift()
    view.rerender(React.createElement(InboxPopover, { ...props, unreads: pending }))
    expect(view.queryByTestId(tid.inboxUnreadCard("p1"))).toBeNull()
    const newer = structuredClone(unreads)
    newer[0]!.channels[0]!.children[0]!.lastUnreadSeq = 24
    view.rerender(React.createElement(InboxPopover, {
      ...props,
      unreads: newer,
      channelReadActions: new Map([["p1", { throughSeq: 23, status: "error" }]]),
    }))
    await act(async () => fireEvent.click(view.getByRole("button", { name: "Retry marking Full authoritative opener content read" })))
    expect(onMarkChannelRead.mock.calls).toEqual([["p1", 23], ["p1", 23]])
    expect(onOpenThread).not.toHaveBeenCalled()
  })
})

function unreadFixture(): UnreadServer[] {
  return [{
    serverId: "s1",
    serverName: "Server",
    channels: [{
      channelId: "f1",
      channelName: "Forum",
      type: "forum",
      lastMessageAt: "2026-08-07T10:00:00.000Z",
      mentionCount: 0,
      children: [
        {
          channelId: "p1",
          channelName: "Full authoritative opener content",
          type: "thread",
          lastMessageAt: "2026-08-07T10:00:00.000Z",
          mentionCount: 0,
          parentChannelId: "f1",
          openerMessageId: "m1",
          openerSeq: 7,
          openerUnread: true,
        },
        {
          channelId: "t1",
          channelName: "Reply-only thread",
          type: "thread",
          lastMessageAt: "2026-08-07T09:00:00.000Z",
          mentionCount: 0,
        },
      ],
    }],
  }]
}

function popover(onOpenChannel: ReturnType<typeof vi.fn>, onOpenThread: ReturnType<typeof vi.fn>) {
  return popoverEl({ unreads: unreadFixture(), hasProjectedUnreads: true, onOpenChannel, onOpenThread })
}

describe("InboxPopover thread opener rows", () => {
  it.each([undefined, 0, 3, 123456])("shows a positive DM count pill on the deck card header: %s", (unreadCount) => {
    mocks.profiles.set("peer", { id: "peer", name: "Mika", discriminator: "0042" })
    const dm: UnreadDm = { channelId: "dm1", otherUserId: "peer", otherUserName: "Mika", otherUserDiscriminator: "0042", otherUserAvatar: "M", otherUserAvatarVersion: 0, lastMessageAt: "2026-10-24T00:00:00Z", unreadCount }
    const onOpenDm = vi.fn()
    const renderer = render(React.createElement(InboxPopover, {
      unreads: [], unreadDms: [dm], mentions: [], marked: [], hasProjectedUnreads: true, hasProjectedMentions: false, onOpenDm,
    }))
    const row = renderer.getByTestId(tid.inboxUnreadDm("dm1"))
    expect(row.querySelector('[title="Mika"]')?.textContent).toBe("Mika#0042")
    const card = renderer.getByTestId(tid.inboxUnreadCard("dm1"))
    const pill = card.querySelector('[data-slot="inbox-card-unread-count"]')
    if (unreadCount) {
      expect(pill).not.toBeNull()
      expect(pill).toHaveAttribute("aria-label", `${unreadCount} unread messages`)
      if (unreadCount > 99) {
        expect(pill!.querySelector('[data-slot="inbox-unread-ellipsis"]')).not.toBeNull()
      } else {
        expect(pill).toHaveTextContent(String(unreadCount))
        expect(pill!.querySelector('[data-slot="inbox-unread-ellipsis"]')).toBeNull()
      }
      expect(row).not.toHaveTextContent(String(unreadCount))
    } else {
      expect(pill).toBeNull()
    }
    expect(row).not.toHaveTextContent("Direct Messages")
    expect(row.querySelector(".text-xs")?.textContent).toBe("#0042")
    fireEvent.click(row)
    expect(onOpenDm).toHaveBeenCalledExactlyOnceWith(dm)
  })

  it("shows server identity and mark-read action on every deck card header", () => {
    const renderer = render(popover(vi.fn(), vi.fn()))
    const icon = renderer.getAllByRole("img", { name: "Server" })[0]!
    expect(icon.style.width).toBe("32px")
    expect(icon.style.height).toBe("32px")
    const check = renderer.getByTestId(tid.inboxMarkChannelRead("f1"))
    expect(check).toHaveAttribute("data-variant", "secondary")
    expect(check).toHaveAttribute("data-size", "icon")
    expect(check.querySelector("svg")).not.toBeNull()
    expect(icon.closest("header")).toBe(check.closest("header"))
    expect(icon.nextElementSibling?.matches("svg")).toBe(false)
    const identity = renderer.getByTestId(tid.inboxUnreadChannel("f1"))
    expect(identity.querySelector("span.size-4 > svg.size-3\\.5")).not.toBeNull()
  })

  it("renders the authoritative opener title and passes parent/opener targets", () => {
    const onOpenChannel = vi.fn()
    const onOpenThread = vi.fn()
    const renderer = render(popover(onOpenChannel, onOpenThread))

    const row = Array.from(renderer.container.querySelectorAll("a, button"))
      .find((button) => textOf(button).includes("Full authoritative opener content"))
    expect(row).toBeDefined()
    fireEvent.click(row!)

    expect(onOpenThread).toHaveBeenCalledWith(
      unreadFixture()[0],
      unreadFixture()[0]!.channels[0],
      unreadFixture()[0]!.channels[0]!.children[0],
    )
    expect(onOpenChannel).not.toHaveBeenCalled()
  })

  it("keeps forum preview controls interactive without hijacking message body clicks", () => {
    const unreads = unreadFixture()
    const server = unreads[0]!
    const parent = server.channels[0]!
    const firstOpener = {
      ...parent.children[0]!,
      openerMessageId: "opener-1",
      openerSeq: 7,
      openerUnread: true as const,
    }
    parent.children = []
    parent.forumOpeners = [firstOpener]
    const openChannel = vi.fn()
    const openThread = vi.fn()
    const openLink = vi.fn()
    const markChannelRead = vi.fn()
    const view = render(React.createElement("div", { tabIndex: 0 }, React.createElement(InboxPopover, {
      unreads, unreadDms: [], mentions: [], marked: [],
      hasProjectedUnreads: true, hasProjectedMentions: false,
      onOpenChannel: openChannel, onOpenThread: openThread, onMarkChannelRead: markChannelRead,
      renderUnreadMessages: ({ openForumPosts }) => React.createElement(
        "div", null,
        React.createElement("span", null, "First post"),
        React.createElement("button", { onClick: openForumPosts?.get("opener-1") }, "Open first thread"),
        React.createElement("a", {
          href: "/help",
          onClick: (event: React.MouseEvent) => { event.preventDefault(); openLink() },
        }, "Reference"),
      ),
    })))
    expect(openThread).not.toHaveBeenCalled()
    expect(markChannelRead).not.toHaveBeenCalled()
    expect(view.queryByTestId(tid.inboxUnreadChild(firstOpener.channelId))).toBeNull()
    fireEvent.click(view.getByText("First post", { exact: true }))
    expect(openChannel).not.toHaveBeenCalled()
    fireEvent.click(view.getByTestId(tid.inboxUnreadChannel(parent.channelId)))
    expect(openChannel).toHaveBeenCalledExactlyOnceWith(server, parent, true)
    fireEvent.click(view.getByRole("button", { name: "Open first thread" }))
    expect(openThread).toHaveBeenCalledExactlyOnceWith(server, parent, firstOpener)
    fireEvent.click(view.getByRole("link", { name: "Reference" }))
    expect(openLink).toHaveBeenCalledOnce()
    expect(markChannelRead).not.toHaveBeenCalled()
  })

  it("passes reply-only children through the same exact thread-row callback", () => {
    const onOpenChannel = vi.fn()
    const onOpenThread = vi.fn()
    const renderer = render(popover(onOpenChannel, onOpenThread))

    const row = Array.from(renderer.container.querySelectorAll("a, button"))
      .find((button) => textOf(button).includes("Reply-only thread"))
    expect(row).toBeDefined()
    fireEvent.click(row!)

    expect(onOpenThread).toHaveBeenCalledWith(
      unreadFixture()[0],
      unreadFixture()[0]!.channels[0],
      unreadFixture()[0]!.channels[0]!.children[1],
    )
    expect(onOpenChannel).not.toHaveBeenCalled()
  })

  it("keeps parent context in unread child cards without creating an unread parent", () => {
    const unreads = unreadFixture()
    unreads[0]!.channels[0]!.hasDirectUnread = false
    const onOpenChannel = vi.fn()
    const renderer = renderPopover({ unreads, hasProjectedUnreads: true, onOpenChannel, onOpenThread: vi.fn() })
    const parentRows = renderer.queryAllByTestId(tid.inboxUnreadChannel("f1"))
    expect(parentRows).toHaveLength(0)
    expect(renderer.queryAllByTestId(tid.inboxUnreadChild("p1"))).toHaveLength(1)
    expect(renderer.getByTestId(tid.inboxUnreadCard("p1"))).toHaveTextContent("Server › Forum")
    expect(onOpenChannel).not.toHaveBeenCalled()
  })

  it("keeps one parent row with its children when both are unread", () => {
    const onOpenChannel = vi.fn()
    const unreads = unreadFixture()
    unreads[0]!.channels[0]!.mentionCount = 2
    unreads[0]!.channels[0]!.unreadCount = 3
    const renderer = renderPopover({ unreads, hasProjectedUnreads: true, onOpenChannel, onOpenThread: vi.fn() })
    const parentRows = renderer.queryAllByTestId(tid.inboxUnreadChannel("f1"))
    expect(parentRows).toHaveLength(1)
    expect(renderer.queryAllByTestId(tid.inboxUnreadChild("p1"))).toHaveLength(1)
    expect(renderer.getByTestId(tid.inboxUnreadCard("f1")).querySelector('[aria-label="3 unread messages"]')).not.toBeNull()
    fireEvent.click(parentRows[0]!)
    expect(onOpenChannel).toHaveBeenCalledWith(
      unreads[0],
      unreads[0]!.channels[0],
      true,
    )
  })

  it("does not let a navigation tombstone hide a new child generation", () => {
    const unreads = unreadFixture()
    unreads[0]!.channels[0]!.hasDirectUnread = false
    unreads[0]!.channels[0]!.children = unreads[0]!.channels[0]!.children.slice(0, 1)
    const renderer = renderPopover({ unreads, hasProjectedUnreads: true, onOpenThread: vi.fn() })
    expect(renderer.queryAllByTestId(tid.inboxUnreadChannel("f1"))).toHaveLength(0)
    expect(renderer.queryAllByTestId(tid.inboxUnreadChild("p1"))).toHaveLength(1)
    expect(renderer.queryAllByTestId(tid.inboxUnreadChild("t1"))).toHaveLength(0)
  })

  it("renders canonical direct and child truth without tombstone filtering", () => {
    const onOpenChannel = vi.fn()
    const unreads = unreadFixture()
    const parent = unreads[0]!.channels[0]!
    parent.mentionCount = 2
    parent.unreadCount = 3
    parent.children[0]!.unreadCount = 5
    parent.children[1]!.unreadCount = 1
    const renderer = renderPopover({ unreads, hasProjectedUnreads: true, onOpenChannel, onOpenThread: vi.fn() })
    const parentRows = renderer.queryAllByTestId(tid.inboxUnreadChannel("f1"))
    const openerRows = renderer.queryAllByTestId(tid.inboxUnreadChild("p1"))
    expect(parentRows).toHaveLength(1)
    expect(openerRows).toHaveLength(1)
    expect(renderer.queryAllByTestId(tid.inboxUnreadChild("t1"))).toHaveLength(1)
    expect(textOf(parentRows[0]!)).toContain("Forum")
    expect(textOf(openerRows[0]!)).toContain("Full authoritative opener content")
    expect(renderer.getByTestId(tid.inboxUnreadCard("f1")).querySelector('[aria-label="3 unread messages"]')).not.toBeNull()
    expect(renderer.getByTestId(tid.inboxUnreadCard("p1")).querySelector('[aria-label="5 unread messages"]')).not.toBeNull()
    expect(renderer.getByTestId(tid.inboxUnreadCard("t1")).querySelector('[aria-label="1 unread message"]')).not.toBeNull()
    fireEvent.click(parentRows[0]!)
    expect(onOpenChannel).toHaveBeenCalledWith(
      unreads[0],
      unreads[0]!.channels[0],
      true,
    )
  })
})

describe("InboxPopover channel mentions", () => {
  it("renders mention previews immediately inside the deck card and navigates from the header", () => {
    mocks.profiles.set("author", { id: "author", name: "Alice", discriminator: "0042", avatar: "A" })
    const onOpenChannel = vi.fn()
    const onMarkChannelRead = vi.fn()
    const mention: Mention = { id: "mention-1", server: "Server", channel: "Forum", channelId: "f1", serverId: "s1", m: { id: "message-1", seq: 7, type: "chat", authorId: "author", content: "Hello there" } }
    const unreads = unreadFixture()
    unreads[0]!.channels[0]!.lastUnreadSeq = 7
    const renderer = renderInboxMessages(React.createElement(InboxPopover, {
      unreads, unreadDms: [], mentions: [mention], marked: [],
      hasProjectedUnreads: true, hasProjectedMentions: true, onOpenChannel, onMarkChannelRead,
    }))
    expect(renderer.getByText("Hello there")).toBeDefined()
    expect(renderer.getByText("Alice")).toBeDefined()
    expect(renderer.getByTestId(tid.inboxUnreadMessages("f1"))).toBeDefined()
    const preview = renderer.getByTestId(tid.inboxMention(mention.id))
    const avatar = preview.querySelector<HTMLElement>('[data-slot="avatar"]')
    expect(avatar).toHaveStyle({ width: "32px", height: "32px" })
    expect(preview.querySelector("[data-message-renderer]")).not.toBeNull()
    fireEvent.click(renderer.getByTestId(tid.inboxUnreadChannel("f1")))
    expect(onOpenChannel).toHaveBeenCalledExactlyOnceWith(unreads[0], unreads[0]!.channels[0], true)
    expect(onMarkChannelRead).not.toHaveBeenCalled()
  })
})

it("uses the same location and renderer for separate saved messages in one channel", () => {
  mocks.categories.set("release", { name: "Release notes" })
  mocks.channels.set("f1", { name: "Forum", type: "forum", categoryId: "release" })
  const marked: Marked[] = ["First", "Second"].map((name, index) => ({
    id: `mark-${index}`,
    server: "Server",
    serverId: "s1",
    channel: "Forum",
    channelId: "f1",
    m: { id: `message-${index}`, seq: index + 1, type: "chat", authorName: "Mika", content: `${name} saved message` },
  }))
  const onUnmark = vi.fn()
  const onOpenMarked = vi.fn()
  const view = renderInboxMessages(React.createElement(InboxPopover, {
    unreads: unreadFixture(), unreadDms: [], mentions: [], marked,
    hasProjectedUnreads: true, hasProjectedMentions: false, onUnmark, onOpenMarked,
  }))
  expect(view.getByTestId(tid.inboxUnreadCard("f1"))).toHaveTextContent("Server › Release notes")
  expect(view.getByTestId(tid.inboxUnreadCard("p1"))).toHaveTextContent("Server › Forum")
  for (const row of marked) {
    const card = view.getByTestId(tid.inboxMarkedCard(row.id))
    const header = card.querySelector("header")!
    const trash = view.getByTestId(tid.inboxUnmark(row.m.id))
    expect(header).toHaveTextContent("Server › Release notes")
    expect(header.lastElementChild).toBe(trash)
    expect(header.querySelector("[aria-expanded]")).toBeNull()
    expect(card.querySelector("[data-message-renderer]")).toHaveTextContent(row.m.content!)
  }
  fireEvent.click(view.getByTestId(tid.inboxUnmark(marked[1]!.m.id)))
  expect(onUnmark).toHaveBeenCalledExactlyOnceWith(marked[1]!.m.id)
  expect(onOpenMarked).not.toHaveBeenCalled()
  fireEvent.click(view.getByText("First saved message"))
  expect(onOpenMarked).toHaveBeenCalledExactlyOnceWith(marked[0])
})

describe("InboxPopover friend requests", () => {
  const friendRequest = {
    row: {
      id: "fr_1",
      userId: "u_friend",
      name: "Ada",
      avatar: "A",
      avatarVersion: 1,
      createdAt: "2026-09-12T01:00:00Z",
    },
  }

  it.each([
    { requests: true, dms: false, servers: false, separators: 0 },
    { requests: false, dms: true, servers: false, separators: 0 },
    { requests: false, dms: false, servers: true, separators: 0 },
    { requests: true, dms: true, servers: false, separators: 1 },
    { requests: true, dms: false, servers: true, separators: 1 },
    { requests: false, dms: true, servers: true, separators: 1 },
    { requests: true, dms: true, servers: true, separators: 2 },
  ])("keeps requests and nonempty channel cards independent: $requests/$dms/$servers", ({ requests, dms, servers }) => {
    const renderer = render(React.createElement(InboxPopover, {
      friendRequests: requests ? [friendRequest] : [],
      unreads: servers ? unreadFixture() : [],
      unreadDms: dms ? [{ channelId: "dm1", otherUserId: "peer", otherUserName: "Peer", otherUserDiscriminator: "0042", otherUserAvatar: "P", otherUserAvatarVersion: 0, lastMessageAt: "2026-10-24T00:00:00Z" }] : [],
      mentions: [], marked: [], hasProjectedUnreads: dms || servers, hasProjectedMentions: false,
    }))
    const totalUnread = (dms ? 1 : 0) + (servers ? 3 : 0)
    expect(renderer.queryAllByTestId(tid.inboxFriendRequest(friendRequest.row.id))).toHaveLength(requests ? 1 : 0)
    // Deck renders up to 3 stacked cards ahead (slots 0, +1, +2) while reporting total count in the deck counter
    expect(renderer.getByTestId(tid.inboxTabScroll("unreads")).querySelectorAll('[data-testid^="community-inbox-unread-card-"]')).toHaveLength(Math.min(3, totalUnread))
    if (totalUnread > 1) {
      expect(renderer.getByTestId(tid.inboxDeckDots)).toHaveAttribute("aria-label", `Unread card 1 of ${totalUnread}`)
    }
  })

  it("renders requests before DMs and servers with sibling navigation/actions", () => {
    mocks.profiles.set("u_friend", { id: "u_friend", name: "Ada", discriminator: "0001" })
    const onOpenFriendRequests = vi.fn()
    const onAcceptFriendRequest = vi.fn()
    const renderer = renderPopover({
      friendRequests: [friendRequest],
      unreads: unreadFixture(),
      unreadDms: [makeUnreadDm({
        channelId: "dm1",
        otherUserId: "u2",
        otherUserName: "Grace",
        otherUserAvatar: "G",
        otherUserAvatarVersion: 1,
        lastMessageAt: "2026-09-12T00:00:00Z",
      })],
      hasProjectedUnreads: true,
      onOpenFriendRequests,
      onAcceptFriendRequest,
      onOpenThread: vi.fn(),
    })
    const text = renderer.container.textContent ?? ""
    expect(text).not.toContain("sent you a friend request")
    const requestTitle = renderer.getByText("Friend requests — 1")
    const dm = renderer.getByTestId(tid.inboxUnreadDm("dm1"))
    const channel = renderer.getByTestId(tid.inboxUnreadChannel("f1"))
    expect(requestTitle.compareDocumentPosition(dm)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(dm.compareDocumentPosition(channel)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)

    const open = renderer.getByTestId(tid.inboxFriendRequestOpen("fr_1"))
    expect(open.textContent).toBe("Ada#0001")
    expect(open.querySelector(".text-xs")?.textContent).toBe("#0001")
    const accept = renderer.getByTestId(tid.inboxFriendRequestAccept("fr_1"))
    const reject = renderer.getByTestId(tid.inboxFriendRequestReject("fr_1"))
    for (const action of [accept, reject]) {
      expect(action).toHaveAttribute("data-variant", "ghost")
      expect(action.querySelector('[data-slot="inbox-action-visual"]')).not.toBeNull()
    }
    expect(open.contains(accept)).toBe(false)
    fireEvent.click(accept)
    expect(onAcceptFriendRequest).toHaveBeenCalledWith(friendRequest)
    expect(onOpenFriendRequests).not.toHaveBeenCalled()
    fireEvent.click(open)
    expect(onOpenFriendRequests).toHaveBeenCalledTimes(1)
  })

  it("keeps request-only state out of Caught up while hiding Mark all read", () => {
    const renderer = renderPopover({ friendRequests: [friendRequest], onMarkAllRead: vi.fn() })
    expect(renderer.queryByText("Caught up")).toBeNull()
    expect(renderer.queryByRole("button", { name: "Mark all read" })).toBeNull()
  })

  it("renders a pending tombstone and an accessible retryable error", () => {
    const onRetryFriendRequest = vi.fn()
    const renderer = renderPopover({
      friendRequests: [{
        ...friendRequest,
        action: "accept",
        status: "error",
        error: "Couldn’t accept this request. Try again.",
      }],
      onRetryFriendRequest,
    })
    expect(renderer.getByRole("status").textContent).toContain("Couldn’t accept")
    fireEvent.click(renderer.getByRole("button", { name: "Retry" }))
    expect(onRetryFriendRequest).toHaveBeenCalledTimes(1)
  })

  it("announces row-local pending state and locks only that request", () => {
    const renderer = renderPopover({
      friendRequests: [{ ...friendRequest, action: "accept", status: "pending" }],
    })
    expect(renderer.getByTestId(tid.inboxFriendRequest("fr_1"))).toHaveAttribute(
      "aria-busy",
      "true",
    )
    expect(renderer.getByTestId(tid.inboxFriendRequestAccept("fr_1"))).toBeDisabled()
    expect(renderer.getByTestId(tid.inboxFriendRequestReject("fr_1"))).toBeDisabled()
  })

  it("aligns friend request horizontal gutters with the unread deck and collapses single-card fan depth", () => {
    const renderer = renderPopover({
      friendRequests: [friendRequest],
      unreadDms: [makeUnreadDm({
        channelId: "dm1",
        otherUserId: "u2",
        otherUserName: "Grace",
        otherUserAvatar: "G",
        otherUserAvatarVersion: 1,
        lastMessageAt: "2026-09-12T00:00:00Z",
      })],
      hasProjectedUnreads: true,
    })
    const requestRow = renderer.getByTestId(tid.inboxFriendRequest("fr_1"))
    const scrollContent = requestRow.parentElement!
    expect(scrollContent.className).toContain("px-4")
    expect(scrollContent.className).toContain("sm:px-8")
    const deck = renderer.getByTestId(tid.inboxUnreadDeck)
    expect(deck).toHaveAttribute("data-fanned", "false")
    expect(deck).toHaveAttribute("data-fan-depth", "0")
  })
})

it("keeps failed marked reads distinct from empty and disables pending retry", () => {
  const onRetryMarked = vi.fn()
  const props = popoverProps({ markedError: true, onRetryMarked })
  const renderer = render(React.createElement(InboxPopover, props))
  expect(renderer.queryByText("No marked messages")).toBeNull()
  fireEvent.click(renderer.getByRole("button", { name: "Retry" }))
  expect(onRetryMarked).toHaveBeenCalledOnce()
  renderer.rerender(React.createElement(InboxPopover, { ...props, markedRetrying: true }))
  expect(renderer.getByRole("button", { name: "Retrying…" })).toBeDisabled()
  renderer.rerender(React.createElement(InboxPopover, { ...props, markedError: false }))
  expect(renderer.getByText("No marked messages")).toBeInTheDocument()
})

describe("InboxPopover attention errors", () => {
  it("shows Marked failure and retries without claiming an empty list", () => {
    const onRetryMarked = vi.fn()
    const renderer = renderPopover({ markedError: true, onRetryMarked })
    const marked = renderer.getByTestId(tid.inboxTabScroll("marked"))
    expect(marked.textContent).not.toContain("No marked messages")
    expect(marked.querySelector('[role="alert"]')?.textContent).toContain("Couldn't load Inbox")
    fireEvent.click(renderer.getByRole("button", { name: "Retry" }))
    expect(onRetryMarked).toHaveBeenCalledOnce()
    renderer.rerender(popoverEl({ markedError: false }))
    expect(marked.textContent).toContain("No marked messages")
  })

  it("shows Retry instead of Caught up on an initial attention failure", () => {
    const onRetryAttention = vi.fn()
    const renderer = renderPopover({ attentionError: true, onRetryAttention })
    expect(renderer.queryByText("Caught up")).toBeNull()
    expect(renderer.getAllByRole("alert")).toHaveLength(1)
    expect(renderer.getAllByRole("alert")[0]).toHaveTextContent("Couldn\'t load Inbox")
    fireEvent.click(renderer.getAllByRole("button", { name: "Retry" })[0]!)
    expect(onRetryAttention).toHaveBeenCalledTimes(1)
  })

  it("keeps Pinned tab loading and failure states distinct from empty and wires retry", () => {
    const onRetryPinned = vi.fn()
    const baseProps = popoverProps({ pinnedDms: [], activeTab: "pinned", onRetryPinned })
    const renderer = render(React.createElement(InboxPopover, { ...baseProps, pinnedLoading: true }))
    const pinned = renderer.getByTestId(tid.inboxTabScroll("pinned"))
    expect(pinned.querySelector('[role="status"]')).not.toBeNull()
    expect(pinned.textContent).not.toContain("No pinned chats")

    renderer.rerender(React.createElement(InboxPopover, { ...baseProps, pinnedLoading: false, pinnedError: true }))
    expect(pinned.textContent).not.toContain("No pinned chats")
    expect(pinned.querySelector('[role="alert"]')?.textContent).toContain("Couldn't load pinned chats")
    fireEvent.click(renderer.getByRole("button", { name: "Retry" }))
    expect(onRetryPinned).toHaveBeenCalledOnce()

    renderer.rerender(React.createElement(InboxPopover, {
      ...baseProps,
      pinnedLoading: false,
      pinnedError: true,
      pinnedRetrying: true,
    }))
    expect(renderer.getByRole("button", { name: "Retrying…" })).toBeDisabled()

    renderer.rerender(React.createElement(InboxPopover, { ...baseProps, pinnedLoading: false, pinnedError: false }))
    expect(pinned.textContent).toContain("No pinned chats")
    renderer.unmount()
  })
})

describe("InboxPopover DM rows", () => {
  it("renders standard Message rows without avatar, gutter, or author name while keeping timestamps in DM previews", () => {
    mocks.profiles.set("peer", { id: "peer", name: "Mika", discriminator: "0042", avatar: "M" })
    const dm: UnreadDm = {
      channelId: "dm1", otherUserId: "peer", otherUserName: "Mika", otherUserAvatar: "M", otherUserAvatarVersion: 0,
      lastMessageAt: "2026-10-24T00:01:00Z", lastUnreadSeq: 8,
    }
    const mention: Mention = {
      id: "mention-dm", channelId: dm.channelId, server: "", channel: "Mika",
      m: { id: "m7", seq: 7, type: "chat", authorId: "peer", createdAt: "2026-10-24T00:00:00Z", content: "First DM body" },
    }
    const next: Mention = {
      ...mention,
      id: "mention-next",
      m: { ...mention.m, id: "m8", seq: 8, createdAt: "2026-10-24T00:01:00Z", content: "Second DM body" },
    }
    const saved: Marked = {
      id: "mark-dm", channelId: dm.channelId, serverId: null, server: "", channel: "Mika",
      m: { id: "m9", seq: 9, type: "chat", authorName: "Sender", content: "Saved DM body" },
    }
    const view = renderInboxMessages(React.createElement(InboxPopover, {
      unreads: [], unreadDms: [dm], mentions: [mention, next], marked: [saved],
      hasProjectedUnreads: true, hasProjectedMentions: true,
    }))
    const unread = view.getByTestId(tid.inboxUnreadCard(dm.channelId))
    const marked = view.getByTestId(tid.inboxMarkedCard(saved.id))
    for (const card of [unread, marked]) {
      const avatar = card.querySelector<HTMLElement>('header [data-slot="avatar"]')
      expect(avatar).toHaveStyle({ width: "32px", height: "32px" })
      expect(card.querySelector('[data-slot="inbox-card-divider"]')).toBeNull()
    }
    const firstRow = view.getByTestId(tid.inboxMention(mention.id))
    const secondRow = view.getByTestId(tid.inboxMention(next.id))
    const savedRow = marked.querySelector<HTMLElement>('[data-slot="inbox-card-messages"] > div')!

    expect(firstRow.querySelector('[data-message-author-line] time')).not.toBeNull()
    expect(secondRow.querySelector('[data-message-author-line]')).toBeNull()
    expect(savedRow.querySelector('[data-message-author-line]')).toBeNull()

    for (const { row, content } of [
      { row: firstRow, content: "First DM body" },
      { row: secondRow, content: "Second DM body" },
      { row: savedRow, content: "Saved DM body" },
    ]) {
      const rendered = row.querySelector("[data-message-renderer]")!
      expect(rendered).toHaveTextContent(content)
      expect(rendered).not.toHaveTextContent(/Mika|Sender/)
      expect(rendered.querySelector('[data-slot="avatar"]')).toBeNull()
      expect(rendered.querySelector(".w-8")).toBeNull()
    }
  })

  it("shows a new timestamp header on DM messages after a grouping gap while omitting avatar and author name", () => {
    mocks.profiles.set("peer", { id: "peer", name: "Mika", discriminator: "0042", avatar: "M" })
    const dm: UnreadDm = {
      channelId: "dm-bursts", otherUserId: "peer", otherUserName: "Mika", otherUserAvatar: "M", otherUserAvatarVersion: 0,
      lastMessageAt: "2026-10-24T00:15:00Z", lastUnreadSeq: 4,
    }
    const mentions: Mention[] = [
      { id: "b1", channelId: dm.channelId, server: "", channel: "Mika", m: { id: "mb1", seq: 1, type: "chat", authorId: "peer", createdAt: "2026-10-24T00:00:00Z", content: "One" } },
      { id: "b2", channelId: dm.channelId, server: "", channel: "Mika", m: { id: "mb2", seq: 2, type: "chat", authorId: "peer", createdAt: "2026-10-24T00:01:00Z", content: "Two" } },
      { id: "b3", channelId: dm.channelId, server: "", channel: "Mika", m: { id: "mb3", seq: 3, type: "chat", authorId: "peer", createdAt: "2026-10-24T00:15:00Z", content: "Later message" } },
    ]
    const view = renderInboxMessages(React.createElement(InboxPopover, {
      unreads: [], unreadDms: [dm], mentions, marked: [],
      viewerUserId: "u_viewer",
      hasProjectedUnreads: true, hasProjectedMentions: true,
    }))
    expect(view.getByTestId(tid.inboxMention("b1")).querySelector('[data-message-author-line] time')).not.toBeNull()
    expect(view.getByTestId(tid.inboxMention("b2")).querySelector('[data-message-author-line]')).toBeNull()
    expect(view.getByTestId(tid.inboxMention("b3")).querySelector('[data-message-author-line] time')).not.toBeNull()
    for (const id of ["b1", "b2", "b3"]) {
      const rendered = view.getByTestId(tid.inboxMention(id)).querySelector("[data-message-renderer]")!
      expect(rendered).not.toHaveTextContent(/Mika/)
      expect(rendered.querySelector('[data-slot="avatar"]')).toBeNull()
      expect(rendered.querySelector(".w-8")).toBeNull()
    }
  })

  it("keeps author attribution when a marked DM message was sent by someone other than the peer", () => {
    mocks.profiles.set("peer", { id: "peer", name: "Mika", discriminator: "0042", avatar: "M" })
    mocks.profiles.set("viewer", { id: "viewer", name: "Gus", discriminator: "1813", avatar: "G" })
    mocks.dms.push({ id: "dm1", userId: "peer", name: "Mika", discriminator: "0042", avatar: "M" })
    const selfSaved: Marked = {
      id: "mark-self-dm",
      channelId: "dm1",
      serverId: null,
      server: "",
      channel: "Mika",
      m: { id: "m10", seq: 10, type: "chat", authorId: "viewer", authorName: "Gus", content: "My own saved DM" },
    }
    const view = renderInboxMessages(React.createElement(InboxPopover, {
      unreads: [], unreadDms: [], mentions: [], marked: [selfSaved],
      hasProjectedUnreads: false, hasProjectedMentions: false,
    }))
    const card = view.getByTestId(tid.inboxMarkedCard(selfSaved.id))
    const rendered = card.querySelector("[data-message-renderer]")!
    expect(rendered).toHaveTextContent("Gus")
    expect(rendered).toHaveTextContent("My own saved DM")
    expect(rendered.querySelector('[data-slot="avatar"]')).toHaveStyle({ width: "32px", height: "32px" })
  })

  it("opens the same DM from its header and preview text", () => {
    const dm = makeUnreadDm({
      channelId: "dm-new",
      otherUserId: "user-new",
      otherUserName: "New peer",
      otherUserDiscriminator: "2222",
      otherUserAvatar: "N",
      lastMessageAt: "2026-08-24T00:00:00.000Z",
    })
    const onOpenDm = vi.fn()
    const renderer = renderPopover({
      unreadDms: [dm],
      hasProjectedUnreads: true,
      onOpenThread: vi.fn(),
      onOpenDm,
      renderUnreadMessages: () => React.createElement("span", null, "Current DM preview"),
    })

    const row = renderer.getByTestId(tid.inboxUnreadDm(dm.channelId))
    expect(row).toHaveAttribute("href", "/c/me/dm-new")
    expect(row).not.toHaveAttribute("data-prefetch")
    fireEvent.pointerEnter(row)
    expect(row).not.toHaveAttribute("data-prefetch")
    expect(onOpenDm).not.toHaveBeenCalled()
    fireEvent.click(row)
    fireEvent.click(renderer.getByText("Current DM preview"))
    expect(onOpenDm.mock.calls).toEqual([[dm]])
  })
})

describe("InboxPopover responsive continuity", () => {
  it("keeps active tab controlled and notifies when Marked tab is selected", () => {
    const onActiveTabChange = vi.fn()
    const onMarkedTabSelected = vi.fn()
    const renderer = renderPopover({
      marked: [
        {
          id: "mk-1",
          server: "Studio",
          serverId: "s1",
          channel: "general",
          channelId: "ch1",
          m: { id: "m1", seq: 1, type: "chat", authorName: "Alice", content: "First marked" },
        },
        {
          id: "mk-2",
          server: "Studio",
          serverId: "s1",
          channel: "design",
          channelId: "ch2",
          m: { id: "m2", seq: 2, type: "chat", authorName: "Bob", content: "Second marked" },
        },
      ],
      activeTab: "marked",
      onActiveTabChange,
      onMarkedTabSelected,
      surface: "mobile",
    })

    const tabs = mocks.tabs.mock.calls.at(-1)![0] as {
      onValueChange: (value: string) => void
      value: string
    }
    expect(tabs.value).toBe("marked")
    tabs.onValueChange("marked")
    expect(onActiveTabChange).toHaveBeenCalledWith("marked")
    expect(onMarkedTabSelected).toHaveBeenCalledOnce()

    const markedPanel = renderer.getByTestId(tid.inboxTabScroll("marked"))
    expect(markedPanel.querySelector(`[data-testid="${tid.inboxMarkedCard("mk-1")}"]`)).not.toBeNull()
    expect(markedPanel.querySelector(`[data-testid="${tid.inboxMarkedCard("mk-2")}"]`)).not.toBeNull()
    expect(renderer.getByTestId(tid.inboxTabList)).toBeInTheDocument()
    expect(renderer.container.querySelector("h2")).toBeInTheDocument()
  })

  it("does not reserve extension header space for a shell close button and renders Mark all read inside the Inbox Dock when unreads exist", () => {
    const onMarkAllRead = vi.fn()
    const emptyRenderer = renderPopover({ onMarkAllRead, surface: "extension" })

    const header = emptyRenderer.container.querySelector('[data-slot="inbox-header"]')
    expect(header).toBeInTheDocument()
    expect(header?.querySelector("h2")).toBeInTheDocument()
    expect(header?.contains(emptyRenderer.getByTestId(tid.inboxTabList))).toBe(true)
    expect(emptyRenderer.container.querySelector('[data-slot="separator"]')).toBeNull()
    expect(emptyRenderer.queryByRole("button", { name: "Mark all read" })).toBeNull()

    emptyRenderer.rerender(popoverEl({
      unreads: unreadFixture(),
      hasProjectedUnreads: true,
      onMarkAllRead,
      surface: "extension",
    }))
    const markAll = emptyRenderer.getByRole("button", { name: "Mark all read" })
    expect(header?.contains(markAll)).toBe(true)
    expect(header?.lastElementChild).toBe(markAll)
    expect(markAll.querySelector("svg.lucide-check-check")).not.toBeNull()
    expect(emptyRenderer.getByTestId(tid.inboxTabScroll("unreads")).contains(markAll)).toBe(false)
    fireEvent.click(markAll)
    expect(onMarkAllRead).toHaveBeenCalledTimes(1)
  })

  it("renders Mark all read at the right end of the Inbox Dock only on the Unreads tab and exposes only Unreads and Marked tabs", () => {
    const onMarkAllRead = vi.fn()
    const renderer = renderPopover({
      unreads: unreadFixture(),
      activeTab: "unreads",
      hasProjectedUnreads: true,
      onMarkAllRead,
    })

    const markAllButtons = renderer.getAllByRole("button", { name: "Mark all read" })
    expect(markAllButtons).toHaveLength(1)
    const markAll = markAllButtons[0]!
    expect(renderer.container.querySelector('[data-slot="inbox-header"]')?.contains(markAll)).toBe(true)
    expect(renderer.container.querySelector('tabs-content[value="unreads"]')?.contains(markAll)).toBe(false)
    expect(renderer.container.querySelector('tabs-content[value="todo"]')).toBeNull()
    expect(renderer.container.querySelector('tabs-content[value="marked"]')?.contains(markAll)).toBe(false)
    expect(renderer.queryByRole("tab", { name: /Questions/i })).toBeNull()

    renderer.rerender(popoverEl({
      unreads: unreadFixture(),
      activeTab: "marked",
      hasProjectedUnreads: true,
      onMarkAllRead,
    }))
    expect(renderer.queryByRole("button", { name: "Mark all read" })).toBeNull()
  })
})

describe("InboxPopover Questions in unified Unreads stream", () => {
  it("renders pending question cards and submits directly inside Inbox without navigating away", async () => {
    const card = makeDecisionCard("Confirm release timing", "When should we publish?", [
      { id: "today", label: "Today", recommended: true },
      { id: "next", label: "Next week" },
    ], undefined, { id: "timing" })
    const todo = makeInboxTodo({
      messageId: "m_q1",
      channelId: "thread_1",
      channel: "gus-issues",
      createdAt: "2026-11-21T07:00:00.000Z",
      summary: "Confirm release timing",
      decisionCard: card,
      m: { seq: 12 },
    })
    const onOpenTodo = vi.fn()
    const onSubmitTodo = vi.fn(async () => ({ replyToId: "m_q1" }))
    const onDismissTodo = vi.fn()

    const renderer = renderPopover({
      todos: [todo],
      activeTab: "unreads",
      viewerUserId: "u_gus",
      hasProjectedUnreads: true,
      onOpenTodo,
      onSubmitTodo,
      onDismissTodo,
    })

    expect(renderer.getByTestId(tid.inboxTabScroll("unreads"))).toBeInTheDocument()
    expect(renderer.getByTestId(tid.inboxTodoCard("m_q1"))).toBeInTheDocument()
    expect(renderer.getByLabelText("1 pending question")).toHaveTextContent("1")

    fireEvent.click(renderer.getByText("Today"))
    fireEvent.click(renderer.getByRole("button", { name: "Send answer" }))

    await waitFor(() => {
      expect(onSubmitTodo).toHaveBeenCalledTimes(1)
    })
    expect(onSubmitTodo).toHaveBeenCalledWith(
      todo,
      "Confirm release timing: Today",
      expect.any(String),
    )
    expect(onOpenTodo).not.toHaveBeenCalled()

    fireEvent.click(renderer.getByTestId(tid.inboxTodoDismiss("m_q1")))
    expect(onDismissTodo).toHaveBeenCalledExactlyOnceWith(todo)
    expect(onOpenTodo).not.toHaveBeenCalled()

    fireEvent.click(renderer.getByTestId(tid.inboxTodoOpen("m_q1")))
    expect(onOpenTodo).toHaveBeenCalledExactlyOnceWith(todo)
  })

  it("shows zero mention badges for a Nothing-muted channel while keeping its assigned question card answerable after reload/reconnect", async () => {
    const card = makeDecisionCard(
      "Approve hotfix rollout",
      "Ship now?",
      [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
      [{ userId: "u_viewer", handle: "viewer#0001" }],
      { multiSelect: false, allowOther: false },
    )
    const todo = makeInboxTodo({
      messageId: "m_muted_q",
      channelId: "ch_nothing",
      server: "Ops",
      channel: "quiet-channel",
      createdAt: "2026-11-26T00:02:00.000Z",
      summary: "Approve hotfix rollout",
      decisionCard: card,
      m: { seq: 2, authorId: "bot_helper", authorName: "Helper" },
    })
    const onSubmitTodo = vi.fn(async () => ({ replyToId: "m_muted_q" }))

    const renderer = renderPopover({
      todos: [todo],
      activeTab: "unreads",
      viewerUserId: "u_viewer",
      hasProjectedUnreads: true,
      onSubmitTodo,
    })

    expect(renderer.queryByTestId(tid.inboxUnreadChannel("ch_nothing"))).toBeNull()
    expect(renderer.queryByTestId(tid.inboxMention("men_regular"))).toBeNull()
    expect(renderer.getByTestId(tid.inboxTodoCard("m_muted_q"))).toBeInTheDocument()

    fireEvent.click(renderer.getByText("Yes"))
    fireEvent.click(renderer.getByRole("button", { name: "Send answer" }))

    await waitFor(() => {
      expect(onSubmitTodo).toHaveBeenCalledTimes(1)
    })
    expect(onSubmitTodo).toHaveBeenCalledWith(
      todo,
      "Approve hotfix rollout: Yes",
      expect.any(String),
    )
  })

  it("renders Caught up with a Check icon (distinct from the Dock Inbox icon) when there are neither pending questions nor unreads", () => {
    const renderer = renderPopover({ todos: [], activeTab: "unreads" })

    const emptyCard = renderer.container.querySelector('[data-slot="inbox-empty-card"]')
    expect(emptyCard).toBeInTheDocument()
    expect(emptyCard).toHaveTextContent("Caught up")
    const emptySvg = emptyCard?.querySelector("svg")
    const dockSvg = renderer.container.querySelector('[data-slot="inbox-header"] svg')
    expect(emptySvg).not.toBeNull()
    expect(dockSvg).not.toBeNull()
    expect(emptySvg?.innerHTML).not.toBe(dockSvg?.innerHTML)
  })

  it("renders a plus suffix on the Todo badge when pending questions are truncated", () => {
    const todo = makeInboxTodo({
      messageId: "m_q2",
      channelId: "c1",
      serverId: "s1",
      channel: "general",
      createdAt: "2026-09-27T00:00:00.000Z",
      summary: "Ship now?",
      decisionCard: makeDecisionCard(
        "Ship now?",
        "Ship now?",
        [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
        undefined,
        { multiSelect: false, allowOther: false },
      ),
      m: { authorId: "u_bot", authorName: "Evan", authorAvatar: null, authorAvatarVersion: 0, seq: 5 },
    })
    const renderer = renderPopover({ todos: [todo], todosTruncated: true, activeTab: "unreads" })

    expect(renderer.getByLabelText("1+ pending questions")).toHaveTextContent("1+")
  })

  it("submits free-text Todo reply via persistent inline bar, validates replyToId, and preserves ChannelIcon aspect ratio", async () => {
    const card = makeDecisionCard("Confirm release timing", "When should we publish?", [
      { id: "today", label: "Today", recommended: true },
      { id: "next", label: "Next week" },
    ], undefined, { id: "timing" })
    const todo = makeInboxTodo({
      messageId: "m_q3",
      channelId: "ch_uiux",
      summary: "Confirm release timing",
      decisionCard: card,
    })
    const onOpenTodo = vi.fn()
    const onReplyTodo = vi.fn()
      .mockResolvedValueOnce({ replyToId: null })
      .mockResolvedValueOnce({ replyToId: "m_q3" })
    const todoProps = {
      todos: [todo],
      activeTab: "unreads" as const,
      viewerUserId: "u_gus",
      hasProjectedUnreads: true,
      onOpenTodo,
      onReplyTodo,
    }
    const renderer = renderPopover(todoProps)

    const headerButton = renderer.getByTestId(tid.inboxTodoOpen("m_q3"))
    const channelIcon = headerButton.querySelector("svg[viewBox='7 0 14 24']")
    expect(channelIcon).not.toBeNull()

    await withMatchMedia((query) => query === "(hover: hover) and (pointer: fine)", async () => {
      renderer.rerender(popoverEl(todoProps))
      const input = renderer.getByTestId(tid.inboxTodoReplyInput("m_q3")) as HTMLTextAreaElement
      const send = renderer.getByTestId(tid.inboxTodoReplySend("m_q3")) as HTMLButtonElement
      expect(send).toBeDisabled()

      fireEvent.change(input, { target: { value: "Hold until afternoon" } })
      expect(send).toBeEnabled()
      fireEvent.keyDown(input, { key: "Enter", shiftKey: true })
      expect(onReplyTodo).not.toHaveBeenCalled()

      fireEvent.click(send)
      await waitFor(() => {
        expect(renderer.getByRole("alert")).toHaveTextContent("couldn't be attached to this question")
      })
      expect(input.value).toBe("Hold until afternoon")
      expect(onOpenTodo).not.toHaveBeenCalled()

      fireEvent.click(send)
      await waitFor(() => {
        expect(onReplyTodo).toHaveBeenCalledTimes(2)
        expect(input.value).toBe("")
      })
      expect(onReplyTodo).toHaveBeenLastCalledWith(todo, "Hold until afternoon", expect.any(String))
      expect(onOpenTodo).not.toHaveBeenCalled()
    })
  })

  it("floats pending question cards ahead of unread channels in one unified horizontal deck and promotes cleanly on dismiss", () => {
    const makeTodo = (id: string, summary: string, channel: string): InboxTodo => makeInboxTodo({
      messageId: id,
      channel,
      summary,
      decisionCard: makeDecisionCard(summary, summary, [
        { id: "yes", label: "Yes", recommended: true },
        { id: "no", label: "No" },
      ], undefined, { id: `q_${id}` }),
    })

    const todo1 = makeTodo("m_d1", "Ship unified Inbox stream?", "gus-uiux")
    const todo2 = makeTodo("m_d2", "Keep 7-dot scrubber?", "gus-issues")
    const onDismissTodo = vi.fn()
    const baseProps = popoverProps({
      unreads: unreadFixture(),
      activeTab: "unreads",
      viewerUserId: "u_gus",
      hasProjectedUnreads: true,
      onDismissTodo,
    })
    const view = render(React.createElement(InboxPopover, { ...baseProps, todos: [todo1, todo2] }))

    // 2 pending questions float ahead of the 3 unread channels/threads in one unified deck
    expect(view.getByTestId(tid.inboxUnreadDeck)).toBeInTheDocument()
    expect(view.getByTestId(tid.inboxDeckDots)).toHaveAttribute("aria-label", "Unread card 1 of 5")
    expect(view.getByTestId(tid.inboxTodoCard("m_d1")).closest("[data-deck-slot]")).toHaveAttribute("data-deck-slot", "0")
    expect(view.getByTestId(tid.inboxTodoCard("m_d2")).closest("[data-deck-slot]")).toHaveAttribute("data-deck-slot", "1")
    // Embedded decision cards must not set data-swipe-ignore so horizontal card-deck gestures work
    expect(view.getByTestId(tid.inboxTodoCard("m_d1")).querySelector("[data-swipe-ignore]")).toBeNull()

    const firstUnreadId = baseProps.unreads[0]!.channels[0]!.channelId
    fireEvent.click(view.getByTestId(tid.inboxDeckNext))
    expect(view.getByTestId(tid.inboxDeckDots)).toHaveAttribute("aria-label", "Unread card 2 of 5")
    expect(view.getByTestId(tid.inboxTodoCard("m_d2")).closest("[data-deck-slot]")).toHaveAttribute("data-deck-slot", "0")
    // Slot +1 is now the first unread channel right after the last question
    expect(view.getByTestId(tid.inboxUnreadCard(firstUnreadId)).closest("[data-deck-slot]")).toHaveAttribute("data-deck-slot", "1")

    fireEvent.click(view.getByTestId(tid.inboxTodoDismiss("m_d2")))
    expect(onDismissTodo).toHaveBeenCalledExactlyOnceWith(todo2)
    view.rerender(React.createElement(InboxPopover, { ...baseProps, todos: [todo1] }))
    // Dismissing the second question promotes the first unread channel straight to slot 0
    expect(view.getByTestId(tid.inboxDeckDots)).toHaveAttribute("aria-label", "Unread card 2 of 4")
    expect(view.getByTestId(tid.inboxUnreadCard(firstUnreadId)).closest("[data-deck-slot]")).toHaveAttribute("data-deck-slot", "0")
  })
})

describe("InboxPopover inline reply in Unreads", () => {
  it("renders inline reply in expanded DM, text channel, and thread cards, omits it on forum containers, and clears immediately while sending in background", async () => {
    await withMatchMedia((query) => query === "(hover: hover) and (pointer: fine)", async () => {
      const onOpenChannel = vi.fn()
      const onOpenDm = vi.fn()
      let rejectFirst!: (reason: unknown) => void
      const onReplyChannel = vi.fn()
        .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectFirst = reject }))
        .mockResolvedValueOnce({ id: "m_sent", seq: 9 })

      const renderer = renderPopover({
        unreads: [{
          serverId: "s1",
          serverName: "Alook",
          channels: [
            {
              channelId: "ch_text",
              channelName: "general",
              type: "text",
              lastMessageAt: "2026-11-23T03:00:00.000Z",
              lastUnreadSeq: 8,
              unreadCount: 1,
              mentionCount: 0,
              hasDirectUnread: true,
              children: [{
                channelId: "ch_thread",
                channelName: "release-notes",
                type: "thread",
                lastMessageAt: "2026-11-23T03:01:00.000Z",
                lastUnreadSeq: 3,
                unreadCount: 1,
                mentionCount: 0,
              }],
            },
            {
              channelId: "ch_forum",
              channelName: "gus-issues",
              type: "forum",
              lastMessageAt: "2026-11-23T03:02:00.000Z",
              lastUnreadSeq: 5,
              unreadCount: 1,
              mentionCount: 0,
              hasDirectUnread: true,
              children: [],
            },
          ],
        }],
        unreadDms: [makeUnreadDm({
          channelId: "dm_1",
          otherUserId: "u_alli",
          otherUserName: "Alli",
          otherUserDiscriminator: "6011",
          otherUserAvatar: "A",
          lastMessageAt: "2026-11-23T03:03:00.000Z",
          lastUnreadSeq: 4,
          unreadCount: 1,
        })],
        hasProjectedUnreads: true,
        onOpenChannel,
        onOpenDm,
        onReplyChannel,
      })

      // Deck order: dm_1 (0) -> ch_text (1) -> ch_thread (2) -> ch_forum (3)
      // Only the active card mounts a live TipTap InboxReplyComposer; rear cards render the inert ComposerStaticShell.
      expect(renderer.getByTestId(tid.inboxReplyInput("dm_1"))).toBeInTheDocument()
      expect(renderer.getByTestId(tid.inboxReplyAttach("dm_1"))).toBeInTheDocument()
      expect(renderer.container.querySelectorAll('[data-slot="inbox-reply-composer"]')).toHaveLength(1)
      expect(renderer.queryByTestId(tid.inboxReplyInput("ch_text"))).toBeNull()

      const rearChannelCard = renderer.getByTestId(tid.inboxUnreadCard("ch_text"))
      const rearFooter = rearChannelCard.querySelector<HTMLElement>('[data-slot="inbox-card-footer"]')!
      const rearShell = rearFooter.querySelector<HTMLElement>('[data-slot="community-composer-base"]')!
      expect(rearShell).not.toBeNull()
      expect(rearShell).toHaveAttribute("aria-hidden", "true")
      expect(rearShell).toHaveClass("rounded-(--community-composer-top-radius)", "bg-muted", "shadow-(--e1)", "ring-1", "ring-border/40")
      expect(rearFooter.querySelector('[data-slot="inbox-reply-composer"]')).toBeNull()
      expect(rearFooter.querySelectorAll("button")).toHaveLength(0)
      expect(rearFooter.querySelectorAll("[data-testid]")).toHaveLength(0)
      expect(rearShell.querySelector('[data-slot="composer-placeholder"]')).toHaveAttribute("data-placeholder", "Reply in /general…")
      expect(rearShell.querySelector("svg.lucide-circle-plus, svg.lucide-plus-circle")).not.toBeNull()
      expect(rearShell.querySelector(".community-composer-send-glyph")).not.toBeNull()

      fireEvent.click(renderer.getByTestId(tid.inboxDeckNext))
      // Previous active DM card now renders the inert static shell with its DM placeholder
      const previousDmFooter = renderer.getByTestId(tid.inboxUnreadCard("dm_1")).querySelector<HTMLElement>('[data-slot="inbox-card-footer"]')!
      expect(previousDmFooter.querySelector('[data-slot="inbox-reply-composer"]')).toBeNull()
      expect(previousDmFooter.querySelectorAll("button")).toHaveLength(0)
      expect(previousDmFooter.querySelector('[data-slot="composer-placeholder"]')).toHaveAttribute("data-placeholder", "Reply to Deleted user…")
      const composerWrap = renderer.getByTestId(tid.inboxReplyInput("ch_text"))
      const editable = await waitFor(() => {
        const el = composerWrap.querySelector<HTMLElement>('[contenteditable="true"]')
        expect(el).not.toBeNull()
        return el!
      })
      expect(editable.getAttribute("enterkeyhint")).toBe("send")
      expect(renderer.getByTestId(tid.inboxReplyAttach("ch_text"))).toBeInTheDocument()
      expect(renderer.getByTestId(tid.inboxReplySend("ch_text"))).toBeDisabled()
      expect(renderer.queryByRole("button", { name: "Emoji picker" })).toBeNull()
      fireEvent.click(editable)
      expect(onOpenChannel).not.toHaveBeenCalled()
      expect(onOpenDm).not.toHaveBeenCalled()

      // Attach a file and verify it clears immediately on submit even before the background send resolves
      const fileInput = renderer.getByTestId(tid.inboxReplyFileInput("ch_text")) as HTMLInputElement
      const sampleFile = new File(["hello"], "notes.txt", { type: "text/plain" })
      fireEvent.change(fileInput, { target: { files: [sampleFile] } })
      await waitFor(() => {
        expect(renderer.getByText("notes.txt")).toBeInTheDocument()
      })

      fireEvent.keyDown(editable, { key: "Enter", isComposing: true })
      fireEvent.keyDown(editable, { key: "Enter", shiftKey: true })
      expect(onReplyChannel).not.toHaveBeenCalled()
      fireEvent.keyDown(editable, { key: "Enter" })
      await waitFor(() => {
        expect(onReplyChannel).toHaveBeenCalledTimes(1)
        expect(renderer.queryByText("notes.txt")).toBeNull()
      })
      expect(renderer.getByTestId(tid.inboxReplySend("ch_text")).querySelector(".animate-spin")).toBeNull()
      const firstNonce = onReplyChannel.mock.calls[0]?.[2]
      expect(firstNonce).toEqual(expect.any(String))
      expect(onReplyChannel.mock.calls[0]?.[3]?.attachments?.[0]?.file.name).toBe("notes.txt")

      // If the background send rejects while still mounted, surface the inline alert
      rejectFirst(new Error("Temporary outage"))
      await waitFor(() => {
        expect(renderer.getByRole("alert")).toHaveTextContent("Temporary outage")
      })

      // Sending again uses a fresh nonce and clears immediately
      const retryFile = new File(["retry"], "retry.txt", { type: "text/plain" })
      fireEvent.change(fileInput, { target: { files: [retryFile] } })
      await waitFor(() => {
        expect(renderer.getByText("retry.txt")).toBeInTheDocument()
        expect(renderer.queryByRole("alert")).toBeNull()
      })
      fireEvent.keyDown(editable, { key: "Enter" })
      await waitFor(() => {
        expect(onReplyChannel).toHaveBeenCalledTimes(2)
        expect(renderer.queryByText("retry.txt")).toBeNull()
      })
      expect(onReplyChannel.mock.calls[1]?.[0]).toBe("ch_text")
      expect(onReplyChannel.mock.calls[1]?.[2]).toEqual(expect.any(String))
      expect(onReplyChannel.mock.calls[1]?.[2]).not.toBe(firstNonce)

      fireEvent.click(renderer.getByTestId(tid.inboxDeckNext))
      expect(renderer.getByTestId(tid.inboxReplyInput("ch_thread"))).toBeInTheDocument()

      fireEvent.click(renderer.getByTestId(tid.inboxDeckNext))
      expect(renderer.queryByTestId(tid.inboxReplyInput("ch_forum"))).toBeNull()
    })
  })

  it("allows submitting unread Decision Cards directly inside Unreads without navigating away", async () => {
    const card = makeDecisionCard("Merge PR #1405?", "Merge now?", [
      { id: "yes", label: "Merge", recommended: true },
      { id: "wait", label: "Wait" },
    ], undefined, { id: "merge" })
    const onOpenChannel = vi.fn()
    const onSubmitDecisionCard = vi.fn(async () => ({ replyToId: "m_dc_1" }))

    const renderer = renderPopoverWithQuery({
      unreads: [makeTextServer({ channelId: "ch_1" })],
      mentions: [{
        id: "mention_dc",
        server: "Alook",
        serverId: "s1",
        channel: "gus-uiux",
        channelId: "ch_1",
        m: {
          id: "m_dc_1",
          type: "question",
          seq: 2,
          authorId: "bot_evan",
          authorName: "Evan You",
          createdAt: "2026-11-23T03:00:00.000Z",
          content: "Merge PR #1405?",
          decisionCard: card,
        },
      }],
      viewerUserId: "u_gus",
      hasProjectedUnreads: true,
      hasProjectedMentions: true,
      onOpenChannel,
      onSubmitDecisionCard,
    })

    fireEvent.click(renderer.getByText("Merge"))
    fireEvent.click(renderer.getByRole("button", { name: "Send answer" }))

    await waitFor(() => {
      expect(onSubmitDecisionCard).toHaveBeenCalledTimes(1)
    })
    expect(onSubmitDecisionCard).toHaveBeenCalledWith("ch_1", "m_dc_1", "Merge PR #1405?: Merge", expect.any(String))
    expect(onOpenChannel).not.toHaveBeenCalled()
  })

  it("formats ApiError (429, 403 blocked, generic) and non-Error failures when background send rejects while mounted", async () => {
    await withMatchMedia(() => false, async () => {
      const onReplyChannel = vi.fn()
        .mockRejectedValueOnce(new ApiError("Too many requests", 429))
        .mockRejectedValueOnce(new ApiError("User is blocked", 403))
        .mockRejectedValueOnce(new ApiError("Server overloaded", 500))
        .mockRejectedValueOnce("unexpected")
        .mockResolvedValueOnce({ id: "m_ok", seq: 5 })

      const renderer = renderPopover({
        unreadDms: [makeUnreadDm({ channelId: "dm_err", lastUnreadSeq: 2, unreadCount: 1 })],
        hasProjectedUnreads: true,
        onReplyChannel,
      })

      const fileInput = renderer.getByTestId(tid.inboxReplyFileInput("dm_err")) as HTMLInputElement
      const send = renderer.getByTestId(tid.inboxReplySend("dm_err")) as HTMLButtonElement
      expect(send).toHaveClass("community-composer-send")
      expect(send).toBeDisabled()

      const submitFile = async (name: string) => {
        const file = new File([name], name, { type: "text/plain" })
        fireEvent.change(fileInput, { target: { files: [file] } })
        await waitFor(() => {
          expect(send).toBeEnabled()
          expect(renderer.queryByRole("alert")).toBeNull()
        })
        fireEvent.click(send)
        await waitFor(() => {
          expect(renderer.queryByText(name)).toBeNull()
        })
      }

      await submitFile("first.txt")
      await waitFor(() => {
        expect(renderer.getByRole("alert")).toHaveTextContent("You're sending messages too quickly — wait a moment and try again.")
      })

      await submitFile("second.txt")
      await waitFor(() => {
        expect(renderer.getByRole("alert")).toHaveTextContent("User is blocked")
      })

      await submitFile("third.txt")
      await waitFor(() => {
        expect(renderer.getByRole("alert")).toHaveTextContent("Server overloaded")
      })

      await submitFile("fourth.txt")
      await waitFor(() => {
        expect(renderer.getByRole("alert")).toHaveTextContent("Could not send reply — try again.")
      })

      await submitFile("fifth.txt")
      await waitFor(() => {
        expect(onReplyChannel).toHaveBeenCalledTimes(5)
      })
      expect(renderer.queryByRole("alert")).toBeNull()
    })
  })

  it("pins the unified chat composer in a sticky footer inside the active unread deck card without leaking scroll", async () => {
    await withMatchMedia(() => false, async () => {
      const renderer = renderPopover({
        unreadDms: [makeUnreadDm({ channelId: "dm_kb", lastUnreadSeq: 2, unreadCount: 1 })],
        hasProjectedUnreads: true,
        onReplyChannel: vi.fn().mockResolvedValue({ id: "m_ok", seq: 3 }),
      })

      const composerInput = renderer.getByTestId(tid.inboxReplyInput("dm_kb"))
      const editable = await waitFor(() => {
        const el = composerInput.querySelector<HTMLElement>('[contenteditable="true"]')
        expect(el).not.toBeNull()
        return el!
      })
      const footer = composerInput.closest<HTMLElement>('[data-slot="inbox-card-footer"]')!
      const card = composerInput.closest<HTMLElement>('[data-slot="inbox-deck-card"]')!
      const preview = card.querySelector<HTMLElement>('[data-slot="inbox-card-preview"]')!
      const viewport = preview.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!
      expect(footer).not.toBeNull()
      expect(footer.className).toContain("shrink-0")
      expect(viewport).not.toBeNull()
      expect(viewport.className).toContain("overflow-y-auto")
      expect(viewport.className).toContain("scrollbar-none")
      expect(footer.querySelector('[data-slot="inbox-reply-composer"]')).not.toBeNull()
      expect(footer.querySelector(`[data-testid="${tid.inboxReplySend("dm_kb")}"]`)).not.toBeNull()
      expect(footer.querySelector(`[data-testid="${tid.inboxReplyAttach("dm_kb")}"]`)).not.toBeNull()
      editable.focus()
      expect(document.activeElement).toBe(editable)
    })
  })

  it("supports message quick actions (reaction, copy, reply) in Unread cards and wires reply header + replyToId into the unified composer", async () => {
    await withMatchMedia((query) => query === "(hover: hover) and (pointer: fine)", async () => {
      const onReplyChannel = vi.fn().mockResolvedValue({ id: "m_reply", seq: 3 })
      const onReactMessage = vi.fn()
      const onToggleReactionMessage = vi.fn()
      const onCopyMessage = vi.fn()

      const renderer = renderPopoverWithQuery({
        unreads: [makeTextServer({ channelId: "ch_qa" })],
        mentions: [{
          id: "mention_qa",
          server: "Alook",
          serverId: "s1",
          channel: "gus-uiux",
          channelId: "ch_qa",
          m: {
            id: "m_qa_1",
            seq: 2,
            authorId: "u_gus",
            authorName: "Gus",
            createdAt: "2026-11-23T03:00:00.000Z",
            content: "Please check the card layout",
            reactions: [{ emoji: "👍", count: 1, me: false, userIds: ["u_gus"] }],
          },
        }],
        viewerUserId: "u_evan",
        hasProjectedUnreads: true,
        hasProjectedMentions: true,
        onReplyChannel,
        onReactMessage,
        onToggleReactionMessage,
        onCopyMessage,
      })

      const mentionRow = renderer.getByTestId(tid.inboxMention("mention_qa"))
      const messageRow = mentionRow.querySelector<HTMLElement>("[data-message-context-menu]")!
      expect(messageRow).not.toBeNull()
      // Swipe-to-reply is disabled inside Inbox deck cards so horizontal swipes belong to the card deck
      expect(mentionRow.querySelector("[data-mobile-reply-affordance]")).toBeNull()

      // Existing reaction pill toggles reaction directly
      fireEvent.click(renderer.getByRole("button", { name: /👍/ }))
      expect(onToggleReactionMessage).toHaveBeenCalledWith("ch_qa", false, "m_qa_1", "👍")

      // Hover opens floating quick bar with Reaction, Reply, and Copy
      fireEvent.pointerEnter(messageRow, { pointerType: "mouse" })
      await waitFor(() => {
        expect(renderer.getByRole("button", { name: "Copy text" })).toBeInTheDocument()
      })
      expect(renderer.getByTestId(tid.reactionAdd("m_qa_1"))).toBeInTheDocument()
      expect(renderer.getByRole("button", { name: "Reply" })).toBeInTheDocument()

      fireEvent.click(renderer.getByRole("button", { name: "Copy text" }))
      expect(onCopyMessage).toHaveBeenCalledTimes(1)
      expect(onCopyMessage.mock.calls[0]?.[0]?.id).toBe("m_qa_1")

      // Clicking Reply populates the Composer reply header and cancels cleanly
      fireEvent.click(renderer.getByRole("button", { name: "Reply" }))
      await waitFor(() => {
        const replyPreview = renderer.container.querySelector('[data-slot="composer-reply-preview"]')
        expect(replyPreview).not.toBeNull()
        expect(replyPreview?.textContent).toContain("Replying to Gus")
        expect(replyPreview?.textContent).toContain("Please check the card layout")
      })

      // Sending attaches replyToId to onReplyChannel and clears the reply header
      const fileInput = renderer.getByTestId(tid.inboxReplyFileInput("ch_qa")) as HTMLInputElement
      fireEvent.change(fileInput, { target: { files: [new File(["spec"], "spec.md", { type: "text/plain" })] } })
      await waitFor(() => {
        expect(renderer.getByText("spec.md")).toBeInTheDocument()
      })
      const editable = renderer.getByTestId(tid.inboxReplyInput("ch_qa")).querySelector<HTMLElement>('[contenteditable="true"]')!
      fireEvent.keyDown(editable, { key: "Enter" })
      await waitFor(() => {
        expect(onReplyChannel).toHaveBeenCalledTimes(1)
      })
      expect(onReplyChannel.mock.calls[0]?.[0]).toBe("ch_qa")
      expect(onReplyChannel.mock.calls[0]?.[3]).toEqual(expect.objectContaining({
        replyToId: "m_qa_1",
      }))
      expect(onReplyChannel.mock.calls[0]?.[3]?.attachments?.[0]?.file.name).toBe("spec.md")
      await waitFor(() => {
        expect(renderer.container.querySelector('[data-slot="composer-reply-preview"]')).toBeNull()
      })

      // Re-open reply and test Cancel reply button
      fireEvent.pointerEnter(messageRow, { pointerType: "mouse" })
      fireEvent.click(renderer.getByRole("button", { name: "Reply" }))
      await waitFor(() => {
        expect(renderer.container.querySelector('[data-slot="composer-reply-preview"]')).not.toBeNull()
      })
      fireEvent.click(renderer.getByRole("button", { name: "Cancel reply" }))
      expect(renderer.container.querySelector('[data-slot="composer-reply-preview"]')).toBeNull()
    })
  })

  it("renders Marked messages in the fanned card deck and promotes cleanly when unmarked", () => {
    const markedItems: Marked[] = [
      {
        id: "mk-a",
        server: "Studio",
        serverId: "s1",
        channel: "general",
        channelId: "c1",
        m: { id: "ma", seq: 1, type: "chat", authorName: "Alice", content: "First saved note" },
      },
      {
        id: "mk-b",
        server: "Studio",
        serverId: "s1",
        channel: "design",
        channelId: "c2",
        m: { id: "mb", seq: 2, type: "chat", authorName: "Bob", content: "Second saved note" },
      },
    ]
    const onUnmark = vi.fn()
    const makeProps = (marked: Marked[]) => popoverProps({
      todos: [],
      marked,
      activeTab: "marked",
      onUnmark,
      surface: "extension",
    })

    const view = renderInboxMessages(React.createElement(InboxPopover, makeProps(markedItems)))
    const markedTab = view.getByTestId(tid.inboxTabScroll("marked"))
    expect(markedTab.querySelector(`[data-testid="${tid.inboxDeckDots}"]`)).toHaveAttribute(
      "aria-label",
      "Marked card 1 of 2",
    )

    fireEvent.click(view.getByTestId(tid.inboxUnmark("ma")))
    expect(onUnmark).toHaveBeenCalledWith("ma")

    view.rerender(React.createElement(InboxPopover, makeProps([markedItems[1]!])))
    expect(view.queryByTestId(tid.inboxMarkedCard("mk-a"))).toBeNull()
    expect(view.getByTestId(tid.inboxMarkedCard("mk-b"))).toBeInTheDocument()

    view.rerender(React.createElement(InboxPopover, makeProps([])))
    expect(view.getByText("No marked messages")).toBeInTheDocument()
  })

  it("virtualizes large Marked and Unreads lists while sharing a single sticky-header ResizeObserver", () => {
    const originalResizeObserver = window.ResizeObserver
    let resizeObserverCount = 0
    window.ResizeObserver = class {
      constructor() { resizeObserverCount += 1 }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver

    try {
      const manyMarked: Marked[] = Array.from({ length: 300 }, (_, index) => ({
        id: `mk-${index}`,
        server: "Server",
        serverId: "s1",
        channel: "general",
        channelId: `c-${index}`,
        m: {
          id: `msg-${index}`,
          type: "chat",
          authorId: "u1",
          authorName: "Alice",
          content: `Marked item ${index}`,
          createdAt: "2026-10-01T00:00:00.000Z",
        },
      }))
      const manyUnreads: UnreadServer[] = [{
        serverId: "s1",
        serverName: "Server",
        channels: Array.from({ length: 300 }, (_, index) => ({
          channelId: `uch-${index}`,
          channelName: `channel-${index}`,
          type: "text",
          lastMessageAt: "2026-10-01T00:00:00.000Z",
          lastUnreadSeq: 5,
          unreadCount: 2,
          mentionCount: 0,
          children: [],
        })),
      }]
      const view = renderPopoverWithQuery({
        unreads: manyUnreads,
        todos: [],
        marked: manyMarked,
        hasProjectedUnreads: true,
        activeTab: "marked",
      })
      const renderedMarkedCards = view.container.querySelectorAll('[data-testid^="community-inbox-marked-card-"]')
      const renderedUnreadCards = view.container.querySelectorAll('[data-testid^="community-inbox-unread-card-"]')
      expect(renderedMarkedCards.length).toBeGreaterThan(0)
      expect(renderedMarkedCards.length).toBeLessThan(40)
      expect(renderedUnreadCards.length).toBeGreaterThan(0)
      expect(renderedUnreadCards.length).toBeLessThan(40)
      // Bounded observers across 600 cards (scroll bodies + virtualizers + 1 shared sticky-header observer)
      expect(resizeObserverCount).toBeLessThan(30)
    } finally {
      window.ResizeObserver = originalResizeObserver
    }
  })

  it("re-measures a virtualized unread card on rollback Retry growth and repositions sibling cards without overlap or transform", async () => {
    const allChannels = Array.from({ length: 30 }, (_, index) => ({
      channelId: `uch-${index}`,
      channelName: `channel-${index}`,
      type: "text" as const,
      lastMessageAt: "2026-10-01T00:00:00.000Z",
      lastUnreadSeq: 5,
      unreadCount: 2,
      mentionCount: 0,
      children: [],
    }))
    const onMarkChannelRead = vi.fn(async () => {})
    const makeProps = (
      channels: typeof allChannels,
      channelReadActions?: ReadonlyMap<string, { status: "pending" | "error"; throughSeq: number }>,
    ) => popoverProps({
      unreads: [{ serverId: "s1", serverName: "Server", channels }],
      todos: [],
      hasProjectedUnreads: true,
      activeTab: "unreads",
      onMarkChannelRead,
      channelReadActions,
    })

    const view = renderInboxMessages(React.createElement(InboxPopover, makeProps(allChannels)))
    const initialCards = view.container.querySelectorAll('[data-testid^="community-inbox-unread-card-"]')
    expect(initialCards.length).toBe(3)
    expect(view.getByTestId(tid.inboxDeckDots)).toHaveAttribute("aria-label", "Unread card 1 of 30")

    // Optimistically remove uch-0, letting uch-1 promote to slot 0.
    view.rerender(React.createElement(InboxPopover, makeProps(allChannels.slice(1))))
    expect(view.getByTestId(tid.inboxDeckDots)).toHaveAttribute("aria-label", "Unread card 1 of 29")
    expect(view.container.querySelector('[data-deck-slot="0"] [data-testid="community-inbox-unread-card-uch-1"]')).not.toBeNull()

    // Roll back uch-0 at index 0 with error feedback + Retry button.
    view.rerender(React.createElement(
      InboxPopover,
      makeProps(allChannels, new Map([["uch-0", { status: "error", throughSeq: 5 }]])),
    ))

    const card0 = view.container.querySelector<HTMLElement>('[data-testid="community-inbox-unread-card-uch-0"]')!
    const card1 = view.container.querySelector<HTMLElement>('[data-testid="community-inbox-unread-card-uch-1"]')!
    expect(card0.closest("[data-deck-slot]")?.getAttribute("data-deck-slot")).toBe("0")
    expect(card1.closest("[data-deck-slot]")?.getAttribute("data-deck-slot")).toBe("1")

    const retryButton = card0.querySelector<HTMLButtonElement>('button[aria-label="Retry marking channel-0 read"]')!
    expect(retryButton).not.toBeNull()
    fireEvent.click(retryButton)
    expect(onMarkChannelRead).toHaveBeenCalledTimes(1)
    expect(onMarkChannelRead).toHaveBeenCalledWith("uch-0", 5)
    view.unmount()
  })

  it("renders group_dm unread cards with GroupDmAvatar, group name, and continuation=false", () => {
    const renderUnreadMessages = vi.fn(() => React.createElement("div", { "data-testid": "group-unread-preview" }, "Preview"))
    const onOpenDm = vi.fn()
    const groupDm: UnreadDm = {
      channelId: "grp12345",
      kind: "group_dm",
      otherUserId: "",
      otherUserName: "Launch Crew",
      otherUserDiscriminator: "",
      otherUserAvatar: "L",
      otherUserAvatarVersion: 0,
      memberCount: 3,
      memberPreviews: [
        { id: "u1", name: "Gus", avatar: "G", avatarVersion: 0 },
        { id: "u2", name: "Alice", avatar: "A", avatarVersion: 0 },
        { id: "u3", name: "Alli", avatar: "A", avatarVersion: 0 },
      ],
      lastMessageAt: "2026-10-24T00:00:00Z",
      lastUnreadSeq: 5,
      unreadCount: 2,
    }
    const view = renderPopover({
      unreadDms: [groupDm],
      hasProjectedUnreads: true,
      onOpenDm,
      renderUnreadMessages,
    })
    const row = view.getByTestId(tid.inboxUnreadDm("grp12345"))
    expect(row.querySelector('[title="Launch Crew"]')?.textContent).toBe("Launch Crew")
    expect(row.querySelector('[data-slot="group-dm-avatar"]')).not.toBeNull()
    expect(renderUnreadMessages).toHaveBeenCalledWith(expect.objectContaining({
      channelId: "grp12345",
      continuation: false,
    }))
    fireEvent.click(row)
    expect(onOpenDm).toHaveBeenCalledExactlyOnceWith(groupDm)
    view.unmount()
  })

  it("renders group_dm marked cards with GroupDmAvatar and keeps speaker author visible (continuation=false)", () => {
    mocks.profiles.set("u2", { id: "u2", name: "Alice", discriminator: "0002" })
    mocks.channels.set("grp12345", { id: "grp12345", name: "Launch Crew", type: "group_dm" })
    mocks.dms.push({
      id: "grp12345",
      userId: "",
      kind: "group_dm",
      name: "Launch Crew",
      discriminator: "",
      avatar: "L",
      avatarVersion: 0,
      memberCount: 3,
      memberPreviews: [
        { id: "u1", name: "Gus", avatar: "G", avatarVersion: 0 },
        { id: "u2", name: "Alice", avatar: "A", avatarVersion: 0 },
      ],
      status: "offline",
      preview: "",
      unread: false,
    })
    const view = renderPopover({
      marked: [{
        id: "mk1",
        server: "Server unavailable",
        serverId: null,
        channel: "Launch Crew",
        channelId: "grp12345",
        m: {
          id: "m1",
          seq: 2,
          authorId: "u2",
          authorName: "Alice",
          content: "Ship it",
          createdAt: "2026-10-24T00:00:00Z",
          type: "chat",
        },
      }],
      activeTab: "marked",
    })
    const card = view.getByTestId(tid.inboxMarkedCard("mk1"))
    expect(card.querySelector('[data-slot="group-dm-avatar"]')).not.toBeNull()
    expect(card).toHaveTextContent("Launch Crew")
    expect(card).toHaveTextContent("Alice")
    expect(card).toHaveTextContent("Ship it")
    view.unmount()
  })

  it("opens image previews from Inbox messages without navigating away and keeps the jump trigger on the top-left source chip", () => {
    const onOpenChannel = vi.fn()
    const onPreviewImage = vi.fn()
    const owner = createApplicationOwner()
    const view = renderInboxMessages(
      React.createElement(
        ApplicationOwnerProvider,
        { owner },
        popoverEl({
          unreads: [makeTextServer({ channelId: "ch_img", lastMessageAt: "2026-11-24T05:00:00.000Z", lastUnreadSeq: 3 })],
          mentions: [{
            id: "m_img_mention",
            server: "Alook",
            serverId: "s1",
            channel: "gus-uiux",
            channelId: "ch_img",
            m: {
              id: "m_img_1",
              seq: 3,
              authorId: "bot_alli",
              authorName: "Alli",
              createdAt: "2026-11-24T05:00:00.000Z",
              content: "Screenshot attached",
              attachments: [{
                id: "att_1",
                kind: "image",
                name: "inbox-preview.png",
                url: "https://example.test/inbox-preview.png",
                thumbnailUrl: "https://example.test/inbox-preview-thumb.png",
                width: 800,
                height: 600,
              }],
            },
          }],
          todos: [],
          hasProjectedUnreads: true,
          hasProjectedMentions: true,
          onOpenChannel,
          onPreviewImage,
        }),
      ),
    )

    const imageTrigger = view.getByRole("button", { name: "Open inbox-preview.png" })
    fireEvent.click(imageTrigger)
    expect(onPreviewImage).toHaveBeenCalledTimes(1)
    expect(onPreviewImage).toHaveBeenCalledWith(expect.objectContaining({
      key: "m_img_1:0",
      originalUrl: "https://example.test/inbox-preview.png",
      name: "inbox-preview.png",
    }))
    expect(onOpenChannel).not.toHaveBeenCalled()

    const openChannelChip = view.getByTestId(tid.inboxUnreadChannel("ch_img"))
    expect(openChannelChip).toHaveAttribute("data-slot", "badge")
    expect(openChannelChip.className).toContain("w-fit")
    fireEvent.click(openChannelChip)
    expect(onOpenChannel).toHaveBeenCalledTimes(1)
    view.unmount()
  })

  it("suppresses single-todo duplicate unread cards and replaces mixed-channel duplicate question cards with a clickable Todo jump row", () => {
    const card = makeDecisionCard("Confirm Inbox polish", "Ship now?", [
      { id: "yes", label: "Yes", recommended: true },
      { id: "no", label: "No" },
    ])
    const todoOnly = makeInboxTodo({
      messageId: "m_only",
      channelId: "ch_only",
      serverId: "s1",
      channel: "only-question",
      createdAt: "2026-11-24T05:00:00.000Z",
      summary: "Confirm Inbox polish",
      decisionCard: card,
      m: { seq: 5, authorId: "bot_alli", authorName: "Alli" },
    })
    const todoMixed = makeInboxTodo({
      messageId: "m_mixed_q",
      channelId: "ch_mixed",
      serverId: "s1",
      channel: "mixed-channel",
      createdAt: "2026-11-24T05:01:00.000Z",
      summary: "Confirm Inbox polish",
      decisionCard: card,
      m: { seq: 11, authorId: "bot_alli", authorName: "Alli" },
    })
    const view = renderPopoverWithQuery({
      unreads: [{
        serverId: "s1",
        serverName: "Alook",
        channels: [
          {
            channelId: "ch_only",
            channelName: "only-question",
            type: "text",
            lastMessageAt: "2026-11-24T05:00:00.000Z",
            lastUnreadSeq: 5,
            unreadCount: 1,
            mentionCount: 1,
            hasDirectUnread: true,
            children: [],
          },
          {
            channelId: "ch_mixed",
            channelName: "mixed-channel",
            type: "text",
            lastMessageAt: "2026-11-24T05:02:00.000Z",
            lastUnreadSeq: 12,
            unreadCount: 2,
            mentionCount: 1,
            hasDirectUnread: true,
            children: [],
          },
        ],
      }],
      mentions: [
        {
          id: "men_q",
          server: "Alook",
          serverId: "s1",
          channel: "mixed-channel",
          channelId: "ch_mixed",
          m: todoMixed.m,
        },
        {
          id: "men_chat",
          server: "Alook",
          serverId: "s1",
          channel: "mixed-channel",
          channelId: "ch_mixed",
          m: {
            id: "m_mixed_chat",
            seq: 12,
            authorId: "bot_alli",
            authorName: "Alli",
            createdAt: "2026-11-24T05:02:00.000Z",
            content: "Also attached a follow-up note.",
          },
        },
      ],
      todos: [todoOnly, todoMixed],
      viewerUserId: "u_gus",
      hasProjectedUnreads: true,
      hasProjectedMentions: true,
    })

    // ch_only has unreadCount === 1 covered strictly by todoOnly, so only 3 cards exist: todoOnly, todoMixed, ch_mixed
    expect(view.getByTestId(tid.inboxDeckDots)).toHaveAttribute("aria-label", "Unread card 1 of 3")
    expect(view.queryByTestId(tid.inboxUnreadCard("ch_only"))).toBeNull()

    // Navigate to ch_mixed (index 2)
    fireEvent.click(view.getByTestId(tid.inboxDeckNext))
    fireEvent.click(view.getByTestId(tid.inboxDeckNext))
    const mixedCard = view.getByTestId(tid.inboxUnreadCard("ch_mixed"))
    expect(mixedCard.closest("[data-deck-slot]")).toHaveAttribute("data-deck-slot", "0")
    // Inside ch_mixed, m_mixed_q renders as a compact clickable Todo reference row, not a duplicate full DecisionCard
    expect(mixedCard.querySelector(`[data-testid="${tid.decisionCard}"]`)).toBeNull()
    const todoRef = mixedCard.querySelector<HTMLButtonElement>('[data-slot="inbox-todo-reference"]')!
    expect(todoRef).not.toBeNull()
    expect(todoRef).toHaveTextContent("Confirm Inbox polish")

    // Clicking the reference row jumps the deck straight back to todoMixed (index 1)
    fireEvent.click(todoRef)
    expect(view.getByTestId(tid.inboxTodoCard("m_mixed_q")).closest("[data-deck-slot]")).toHaveAttribute("data-deck-slot", "0")
    view.unmount()
  })

  it("keeps the active unread card selected when a new unread prepends on initial open and right after promotion", () => {
    const channelA = {
      channelId: "ch_a",
      channelName: "alpha",
      type: "text" as const,
      lastMessageAt: "2026-11-24T05:00:00.000Z",
      lastUnreadSeq: 5,
      unreadCount: 1,
      mentionCount: 0,
      hasDirectUnread: true,
      children: [],
    }
    const channelB = {
      channelId: "ch_b",
      channelName: "beta",
      type: "text" as const,
      lastMessageAt: "2026-11-24T04:59:00.000Z",
      lastUnreadSeq: 3,
      unreadCount: 1,
      mentionCount: 0,
      hasDirectUnread: true,
      children: [],
    }
    const dmNew = makeUnreadDm({
      channelId: "dm_new",
      otherUserId: "u_new",
      otherUserName: "Zed",
      otherUserDiscriminator: "0009",
      otherUserAvatar: "Z",
      lastMessageAt: "2026-11-24T05:05:00.000Z",
      unreadCount: 1,
    })
    const dmNewer = makeUnreadDm({
      channelId: "dm_newer",
      otherUserId: "u_newer",
      otherUserName: "Yuki",
      otherUserDiscriminator: "0010",
      otherUserAvatar: "Y",
      lastMessageAt: "2026-11-24T05:06:00.000Z",
      unreadCount: 1,
    })
    const makeProps = (channels: typeof channelA[], unreadDms: UnreadDm[]) => popoverProps({
      unreads: channels.length > 0 ? [{ serverId: "s1", serverName: "Alook", channels }] : [],
      unreadDms,
      todos: [],
      hasProjectedUnreads: true,
      activeTab: "unreads",
    })

    const queryClient = new QueryClient()
    const tree = (channels: typeof channelA[], unreadDms: UnreadDm[]) =>
      React.createElement(
        QueryClientProvider,
        { client: queryClient },
        React.createElement(InboxPopover, makeProps(channels, unreadDms)),
      )

    // Initial open displays ch_a in slot 0 without any arrow interaction.
    const view = render(tree([channelA, channelB], []))
    expect(view.getByTestId(tid.inboxUnreadCard("ch_a")).closest("[data-deck-slot]")).toHaveAttribute("data-deck-slot", "0")

    // A new DM prepends ahead of ch_a -> ch_a must stay active in slot 0.
    view.rerender(tree([channelA, channelB], [dmNew]))
    expect(view.getByTestId(tid.inboxUnreadCard("ch_a")).closest("[data-deck-slot]")).toHaveAttribute("data-deck-slot", "0")
    expect(view.getByTestId(tid.inboxDeckDots)).toHaveAttribute("aria-label", "Unread card 2 of 3")

    // Dismissing ch_a promotes ch_b to slot 0.
    view.rerender(tree([channelB], [dmNew]))
    expect(view.getByTestId(tid.inboxUnreadCard("ch_b")).closest("[data-deck-slot]")).toHaveAttribute("data-deck-slot", "0")

    // Another new unread prepends right after promotion -> ch_b must remain latched in slot 0.
    view.rerender(tree([channelB], [dmNewer, dmNew]))
    expect(view.getByTestId(tid.inboxUnreadCard("ch_b")).closest("[data-deck-slot]")).toHaveAttribute("data-deck-slot", "0")
    expect(view.getByTestId(tid.inboxDeckDots)).toHaveAttribute("aria-label", "Unread card 3 of 3")

    // Even if previously dismissed ch_a gets a normal new unread (no rollback error), ch_b stays active.
    view.rerender(tree([channelA, channelB], [dmNewer, dmNew]))
    expect(view.getByTestId(tid.inboxUnreadCard("ch_b")).closest("[data-deck-slot]")).toHaveAttribute("data-deck-slot", "0")
    expect(view.getByTestId(tid.inboxDeckDots)).toHaveAttribute("aria-label", "Unread card 4 of 4")
    view.unmount()
  })

  it("renders the top header above the localized backdrop halo and full-stage archival empty and error cards", () => {
    const queryClient = new QueryClient()
    const renderTab = (overrides: Partial<InboxPopoverProps>) =>
      React.createElement(QueryClientProvider, { client: queryClient }, popoverEl({ todos: [], ...overrides }))

    const view = render(renderTab({ activeTab: "unreads" }))

    const backdrop = view.container.querySelector('[data-slot="inbox-backdrop"]')
    const header = view.container.querySelector('[data-slot="inbox-header"]')
    const emptyCard = view.container.querySelector('[data-slot="inbox-empty-card"]')
    expect(backdrop).not.toBeNull()
    expect(header).not.toBeNull()
    expect(emptyCard).not.toBeNull()
    expect(emptyCard!.compareDocumentPosition(header!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(emptyCard!.parentElement?.querySelectorAll('[aria-hidden="true"]')).toHaveLength(1)
    expect(view.getByText("Caught up")).toBeInTheDocument()

    view.rerender(renderTab({ activeTab: "marked" }))
    expect(view.container.querySelector('[data-slot="inbox-empty-card"]')).not.toBeNull()
    expect(view.getByText("No marked messages")).toBeInTheDocument()

    const onRetryAttention = vi.fn()
    view.rerender(renderTab({ activeTab: "unreads", attentionError: true, onRetryAttention }))
    expect(view.getByText("Couldn't load Inbox")).toBeInTheDocument()
    view.getByRole("button", { name: "Retry" }).click()
    expect(onRetryAttention).toHaveBeenCalledOnce()

    view.unmount()
  })

  it("jumps to quoted original messages from Inbox Unreads and Marked cards and keeps deleted quotes non-interactive", () => {
    const onOpenReplyTarget = vi.fn()
    const onOpenMarked = vi.fn()
    const unreadServer = makeTextServer(
      { channelId: "c1", channelName: "general", lastMessageAt: "2026-10-24T00:05:00Z", lastUnreadSeq: 5 },
      { serverName: "Studio" },
    )
    const mention: Mention = {
      id: "mn-reply",
      server: "Studio",
      serverId: "s1",
      channel: "general",
      channelId: "c1",
      m: {
        id: "m-reply",
        seq: 5,
        type: "chat",
        authorId: "u-alice",
        authorName: "Alice",
        content: "Replying in unread",
        replyTo: { id: "m-orig", authorName: "Bob", text: "Original unread target" },
      },
    }
    const markedLive: Marked = {
      id: "mk-live",
      server: "Studio",
      serverId: "s1",
      channel: "general",
      channelId: "c1",
      m: {
        id: "m-mk-live",
        seq: 6,
        type: "chat",
        authorId: "u-alice",
        authorName: "Alice",
        content: "Marked with live quote",
        replyTo: { id: "m-orig-mk", authorName: "Carol", text: "Original marked target" },
      },
    }
    const markedDeleted: Marked = {
      id: "mk-deleted",
      server: "Studio",
      serverId: "s1",
      channel: "general",
      channelId: "c1",
      m: {
        id: "m-mk-del",
        seq: 7,
        type: "chat",
        authorId: "u-alice",
        authorName: "Alice",
        content: "Marked with deleted quote",
        replyTo: { id: "m-gone", authorName: "Carol", text: "", deleted: true },
      },
    }
    const view = renderPopoverWithQuery({
      unreads: [unreadServer],
      mentions: [mention],
      marked: [markedLive],
      activeTab: "unreads",
      hasProjectedUnreads: true,
      hasProjectedMentions: true,
      onOpenReplyTarget,
      onOpenMarked,
    })

    fireEvent.click(view.getByRole("button", { name: "Show original message: @Bob Original unread target" }))
    expect(onOpenReplyTarget).toHaveBeenCalledWith({
      channelId: "c1",
      serverId: "s1",
      messageId: "m-orig",
    })

    fireEvent.click(view.getByRole("button", { name: "Show original message: @Carol Original marked target" }))
    expect(onOpenReplyTarget).toHaveBeenCalledWith({
      channelId: "c1",
      serverId: "s1",
      messageId: "m-orig-mk",
    })
    expect(onOpenMarked).not.toHaveBeenCalled()

    view.rerender(popoverEl({
      marked: [markedDeleted],
      activeTab: "marked",
      onOpenReplyTarget,
      onOpenMarked,
    }))
    const deletedText = view.getByText("Original message was deleted")
    expect(deletedText.closest("button")).toBeNull()
    fireEvent.click(deletedText)
    expect(onOpenMarked).toHaveBeenCalledWith(markedDeleted)
    view.unmount()
  })

  it("saves and restores per-card scroll offsets across tab switches without resetting on re-render", () => {
    const offsets = new Map<string, number>()
    const getScrollOffset = (tab: "unreads" | "marked", cardKey?: string) => offsets.get(`${tab}:${cardKey ?? ""}`) ?? 0
    const onScrollOffsetChange = (tab: "unreads" | "marked", scrollTop: number, cardKey?: string) => {
      offsets.set(`${tab}:${cardKey ?? ""}`, scrollTop)
    }
    const unreadServer = makeTextServer(
      { channelId: "c1", channelName: "general", lastMessageAt: "2026-10-24T00:05:00Z", lastUnreadSeq: 5 },
      { serverName: "Studio" },
    )
    const mention: Mention = {
      id: "mn-scroll",
      server: "Studio",
      serverId: "s1",
      channel: "general",
      channelId: "c1",
      m: { id: "m-scroll", seq: 5, type: "chat", authorId: "u-alice", authorName: "Alice", content: "Scrollable body" },
    }
    const baseProps = popoverProps({
      unreads: [unreadServer],
      mentions: [mention],
      hasProjectedUnreads: true,
      hasProjectedMentions: true,
      getScrollOffset,
      onScrollOffsetChange,
    })
    const view = renderInboxMessages(React.createElement(InboxPopover, { ...baseProps, activeTab: "unreads" }))
    const viewport = view.getByTestId(tid.inboxUnreadCard("c1"))
      .querySelector<HTMLDivElement>('[data-slot="inbox-card-preview"] [data-slot="scroll-area-viewport"]')!
    Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: 800 })
    Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 300 })
    viewport.scrollTop = 180
    fireEvent.scroll(viewport)
    expect(offsets.get("unreads:ch:c1")).toBe(180)

    // Unmount and remount (simulating closing & reopening Inbox) restores saved scrollTop.
    view.unmount()
    const reopened = renderInboxMessages(React.createElement(InboxPopover, { ...baseProps, activeTab: "unreads" }))
    const reopenedViewport = reopened.getByTestId(tid.inboxUnreadCard("c1"))
      .querySelector<HTMLDivElement>('[data-slot="inbox-card-preview"] [data-slot="scroll-area-viewport"]')!
    Object.defineProperty(reopenedViewport, "scrollHeight", { configurable: true, value: 800 })
    Object.defineProperty(reopenedViewport, "clientHeight", { configurable: true, value: 300 })
    // Simulate ResizeObserver/initial layout pass when scrollHeight becomes known.
    reopened.rerender(React.createElement(InboxPopover, { ...baseProps, activeTab: "marked" }))
    reopened.rerender(React.createElement(InboxPopover, { ...baseProps, activeTab: "unreads" }))
    const restoredViewport = reopened.getByTestId(tid.inboxUnreadCard("c1"))
      .querySelector<HTMLDivElement>('[data-slot="inbox-card-preview"] [data-slot="scroll-area-viewport"]')!
    Object.defineProperty(restoredViewport, "scrollHeight", { configurable: true, value: 800 })
    Object.defineProperty(restoredViewport, "clientHeight", { configurable: true, value: 300 })
    expect(offsets.get("unreads:ch:c1")).toBe(180)
    reopened.unmount()
  })

  it("renders the Pinned tab trigger without a count badge even when pinned chats exist", () => {
    const view = renderPopoverWithQuery({
      pinnedDms: [{
        channelId: "dm-pin-1",
        kind: "dm",
        name: "Harriett",
        userId: "u-harriett",
        discriminator: "9391",
        avatar: "H",
        preview: "Ready to review",
        activityAt: "2026-12-14T08:00:00.000Z",
        pinnedAt: "2026-12-14T07:00:00.000Z",
        unread: false,
      }],
      activeTab: "pinned",
    })

    const tabList = view.getByTestId(tid.inboxTabList)
    const pinnedTab = tabList.querySelector<HTMLElement>('tabs-trigger[value="pinned"]')!
    expect(pinnedTab).not.toBeNull()
    expect(pinnedTab.textContent?.trim()).toBe("Pinned")
    expect(pinnedTab.querySelector("tabs-count")).toBeNull()
    view.unmount()
  })

  it("forwards mentionsOnly=true and mention-only unreadCount to InboxUnreadMessages while keeping ✓ mark-read throughSeq", () => {
    const renderUnreadMessages = vi.fn(() => React.createElement("div", { "data-testid": "mentions-only-preview" }, "Only mentions"))
    const onMarkChannelRead = vi.fn().mockResolvedValue(undefined)
    const unreads = [makeTextServer({
      channelId: "ch-mentions",
      channelName: "alerts",
      lastMessageAt: "2026-12-16T05:00:00.000Z",
      lastUnreadSeq: 120,
      unreadCount: 2,
      mentionCount: 2,
      mentionsOnly: true,
    }, { serverName: "Workspace" })]
    const view = renderPopoverWithQuery({
      unreads,
      hasProjectedUnreads: true,
      hasProjectedMentions: true,
      renderUnreadMessages,
      onMarkChannelRead,
    })
    try {
      expect(renderUnreadMessages).toHaveBeenCalledWith(expect.objectContaining({
        channelId: "ch-mentions",
        throughSeq: 120,
        mentionsOnly: true,
      }))
      const card = view.getByTestId(tid.inboxUnreadCard("ch-mentions"))
      expect(card.querySelector('[data-slot="inbox-card-unread-count"]')?.textContent).toBe("2")
      fireEvent.click(view.getByTestId(tid.inboxMarkChannelRead("ch-mentions")))
      expect(onMarkChannelRead).toHaveBeenCalledExactlyOnceWith("ch-mentions", 120)
    } finally {
      view.unmount()
    }
  })

  it("auto-expands memory-only Bot DM cards and keeps mixed Bot DM cards collapsed in the static InboxPopover preview renderer", () => {
    mocks.profiles.set("bot-evan", { id: "bot-evan", name: "Evan", avatar: "avatar:beam:Evan", presence: "online" })
    const makeMemoryMsg = (id: string, seq: number) => ({
      id,
      seq,
      type: "chat" as const,
      authorId: "bot-evan",
      authorName: "Evan",
      createdAt: "2026-12-19T13:20:00.000Z",
      content: "Updated memory",
      botMemoryUpdate: {
        kind: "bot_memory_updated" as const,
        version: 1 as const,
        botId: "bot-evan",
        eventId: `ev-${id}`,
        occurredAt: "2026-12-19T13:20:00.000Z",
        memoryChanged: true,
        addedLines: 1,
        removedLines: 0,
        sections: [{
          section: "Red Lines",
          changes: [{ op: "added" as const, text: "- Clamp memory diff entries to 2 lines." }],
        }],
      },
    })

    const memoryOnlyDm = makeUnreadDm({
      channelId: "dm-mem-only",
      kind: "dm",
      otherUserId: "bot-evan",
      otherUserName: "Evan",
      otherUserDiscriminator: "6524",
      otherUserAvatar: "E",
      lastMessageAt: "2026-12-19T13:20:00.000Z",
      lastUnreadSeq: 10,
      unreadCount: 1,
    })
    const mixedDm = makeUnreadDm({
      channelId: "dm-mem-mixed",
      kind: "dm",
      otherUserId: "bot-alli",
      otherUserName: "Alli",
      otherUserDiscriminator: "6011",
      otherUserAvatar: "A",
      lastMessageAt: "2026-12-19T13:22:00.000Z",
      lastUnreadSeq: 21,
      unreadCount: 2,
    })
    const mentions: Mention[] = [
      { id: "m-only-1", server: "", channel: "Evan", channelId: "dm-mem-only", m: makeMemoryMsg("msg-only-1", 10) },
      { id: "m-mix-1", server: "", channel: "Alli", channelId: "dm-mem-mixed", m: makeMemoryMsg("msg-mix-1", 20) },
      {
        id: "m-mix-2",
        server: "",
        channel: "Alli",
        channelId: "dm-mem-mixed",
        m: {
          id: "msg-mix-2",
          seq: 21,
          type: "chat",
          authorId: "bot-alli",
          authorName: "Alli",
          createdAt: "2026-12-19T13:22:00.000Z",
          content: "Ready for your review.",
        },
      },
    ]

    const view = renderPopoverWithQuery({
      unreadDms: [memoryOnlyDm, mixedDm],
      mentions,
      hasProjectedUnreads: true,
    })
    try {
      const onlyCard = view.getByTestId(tid.inboxUnreadCard("dm-mem-only"))
      const onlyRow = onlyCard.querySelector('[data-private-system-event="memory"]')
      const onlyTrigger = onlyCard.querySelector('button[data-slot="memory-update-trigger"]') as HTMLButtonElement
      expect(onlyRow?.getAttribute("data-memory-update-expanded")).toBe("true")
      expect(onlyTrigger.textContent).toBe("Evan updated memory")
      expect(onlyTrigger.querySelector('[data-slot="memory-update-avatar"]')?.getAttribute("aria-hidden")).toBe("true")
      const onlyRail = onlyCard.querySelector('[data-slot="memory-update-editorial-rail"]')
      expect(onlyRail).not.toBeNull()
      expect(onlyRail?.className).toContain("ml-[7.5px]")

      const mixedCard = view.getByTestId(tid.inboxUnreadCard("dm-mem-mixed"))
      const mixedRow = mixedCard.querySelector('[data-private-system-event="memory"]')
      const mixedTrigger = mixedCard.querySelector('button[data-slot="memory-update-trigger"]') as HTMLButtonElement
      expect(mixedRow).not.toBeNull()
      expect(mixedRow?.getAttribute("data-memory-update-expanded")).toBeNull()
      expect(mixedTrigger.textContent).toBe("Evan updated memory")
      expect(mixedTrigger.querySelector('[data-slot="memory-update-avatar"]')?.getAttribute("aria-hidden")).toBe("true")
      expect(mixedCard.querySelector('[data-slot="memory-update-editorial-rail"]')).toBeNull()

      fireEvent.click(onlyTrigger)
      expect(onlyRow?.getAttribute("data-memory-update-expanded")).toBeNull()
    } finally {
      view.unmount()
    }
  })

  it("renders a DM sidechat unread card with Bot Avatar + Bot Name + custom topic (no GroupDmAvatar or #) and jumps directly to dmHref(sidechatId)", () => {
    mocks.profiles.set("bot-alli", {
      id: "bot-alli",
      name: "Alli",
      discriminator: "6011",
      avatar: "A",
      avatarVersion: 1,
      kind: "bot",
    })
    const onOpenDm = vi.fn()
    const titledSidechat: UnreadDm = {
      channelId: "ch_sc_inbox_1",
      kind: "dm_thread",
      parentChannelId: "dm_alli",
      threadName: "Fix OAuth callback race",
      otherUserId: "bot-alli",
      otherUserName: "Alli",
      otherUserDiscriminator: "6011",
      otherUserAvatar: "A",
      otherUserAvatarVersion: 1,
      lastMessageAt: "2026-12-25T03:00:00.000Z",
      lastUnreadSeq: 4,
      unreadCount: 2,
    }
    const view = renderPopoverWithQuery({
      unreadDms: [titledSidechat],
      hasProjectedUnreads: true,
      onOpenDm,
    })
    try {
      const card = view.getByTestId(tid.inboxUnreadCard("ch_sc_inbox_1"))
      const identity = view.getByTestId(tid.inboxUnreadDm("ch_sc_inbox_1"))
      expect(identity).toHaveAttribute("href", "/c/me/ch_sc_inbox_1")
      expect(identity).toHaveTextContent("Alli · Fix OAuth callback race")
      expect(card.textContent?.toLowerCase()).not.toContain("clone")
      expect(card.textContent).not.toContain("Unknown group")
      // Uses single Bot Avatar rather than GroupDmAvatar
      expect(identity.querySelector('[data-slot="group-dm-avatar"]')).toBeNull()

      fireEvent.click(identity)
      expect(onOpenDm).toHaveBeenCalledWith(titledSidechat)
    } finally {
      view.unmount()
    }
  })

  it("renders DM sidechat Todo (decision card) and Marked cards with Bot Avatar + Bot Name + topic instead of GroupDmAvatar (P1 #16)", () => {
    mocks.profiles.set("bot-alli", {
      id: "bot-alli",
      name: "Alli",
      discriminator: "6011",
      avatar: "A",
      avatarVersion: 1,
      kind: "bot",
    })
    mocks.dms = [{
      id: "dm_alli",
      userId: "bot-alli",
      kind: "dm",
      peerKind: "bot",
      name: "Alli",
      discriminator: "6011",
      avatar: "A",
      avatarVersion: 1,
      status: "online",
      preview: "",
    }]
    mocks.channels.set("dm_alli", { id: "dm_alli", type: "dm", name: null })
    mocks.channels.set("ch_sc_inbox_2", { id: "ch_sc_inbox_2", type: "thread", name: "Fix OAuth callback race", parentChannelId: "dm_alli" })

    const todoCard = makeDecisionCard("Ship patch?", "Confirm deploy", [
      { id: "yes", label: "Ship", recommended: true },
      { id: "wait", label: "Wait" },
    ])
    const todoView = renderPopoverWithQuery({
      todos: [{
        id: "todo_sc_1",
        messageId: "m_todo_sc_1",
        channelId: "ch_sc_inbox_2",
        parentChannelId: "dm_alli",
        serverId: null,
        server: "",
        channel: "Fix OAuth callback race",
        m: {
          id: "m_todo_sc_1",
          type: "question",
          seq: 5,
          authorId: "bot-alli",
          authorName: "Alli",
          createdAt: "2026-12-25T03:00:00.000Z",
          content: "Ship patch?",
          decisionCard: todoCard,
        },
      }],
      hasProjectedUnreads: true,
      onOpenTodo: vi.fn(),
    })
    try {
      const card = todoView.getByTestId(tid.inboxTodoCard("m_todo_sc_1"))
      const openBtn = todoView.getByTestId(tid.inboxTodoOpen("m_todo_sc_1"))
      expect(openBtn).toHaveTextContent("Alli · Fix OAuth callback race")
      expect(openBtn).toHaveTextContent("Direct Messages")
      expect(openBtn.textContent).not.toContain("Group chat")
      expect(card.querySelector('[data-slot="group-dm-avatar"]')).toBeNull()
    } finally {
      todoView.unmount()
    }

    const markedView = renderPopoverWithQuery({
      activeTab: "marked",
      marked: [{
        id: "mk_sc_1",
        channelId: "ch_sc_inbox_2",
        parentChannelId: "dm_alli",
        serverId: null,
        server: "",
        channel: "Fix OAuth callback race",
        markedAt: "2026-12-25T03:05:00.000Z",
        m: {
          id: "m_mk_sc_1",
          type: "chat",
          seq: 6,
          authorId: "bot-alli",
          authorName: "Alli",
          createdAt: "2026-12-25T03:02:00.000Z",
          content: "Saved sidechat summary",
        },
      }],
      onOpenMarked: vi.fn(),
    })
    try {
      const card = markedView.getByTestId(tid.inboxMarkedCard("mk_sc_1"))
      expect(card).toHaveTextContent("Alli · Fix OAuth callback race")
      expect(card.textContent).not.toContain("Group chat")
      expect(card.querySelector('[data-slot="group-dm-avatar"]')).toBeNull()
    } finally {
      markedView.unmount()
    }
  })

  it("ignores optional unreadWorkThreads prop without rendering work-thread cards or inflating unread counts", () => {
    const view = renderPopover({
      unreadWorkThreads: [{
        channelId: "wt-1",
        title: "Legacy thread",
        status: "waiting_input",
        needsInput: true,
        lastMessageAt: "2026-12-20T00:00:00.000Z",
        lastUnreadSeq: 3,
        unreadCount: 2,
      }],
    })
    try {
      expect(view.container.querySelector('[data-work-thread="true"]')).toBeNull()
      expect(view.container.textContent).toContain("Caught up")
    } finally {
      view.unmount()
    }
  })
})
