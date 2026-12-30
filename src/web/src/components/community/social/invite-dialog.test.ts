import { createRequire } from "node:module"
import { createElement } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { renderToStaticMarkup } from "react-dom/server"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Friend } from "@/lib/community/models/people"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html?: string, options?: { url?: string }) => {
    window: { document: Document; close(): void }
  }
}

const mocks = vi.hoisted(() => ({
  toastSpy: vi.fn(),
  onlineUserIds: new Set<string>(),
  onlineFriendIds: [] as string[],
  friendsQuery: {
    friends: [] as Friend[],
    totalFriends: 0,
    data: { friends: [] as Friend[] } as { friends: Friend[] } | undefined,
    isLoading: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  },
  trackHumanInvitationSent: vi.fn(),
  trackHumanInvitationCopied: vi.fn(),
}))

vi.mock("sonner", () => ({ toast: mocks.toastSpy }))
vi.mock("@/lib/community-db/projections", async () => ({
  ...await vi.importActual<typeof import("@/lib/community-db/projections")>("@/lib/community-db/projections"),
  useCanonicalProfilesByUserId: () => {
    const profilesByUserId = new Map(mocks.friendsQuery.friends.flatMap((friend) =>
      friend.userId ? [[friend.userId, {
        id: friend.userId,
        name: friend.name,
        discriminator: friend.discriminator,
        avatar: friend.avatar,
        avatarVersion: friend.avatarVersion,
        aboutMe: friend.sub,
        presence: mocks.onlineUserIds.has(friend.userId) || mocks.onlineFriendIds.includes(friend.userId)
          ? "online"
          : "offline",
      }]] : []))
    return profilesByUserId
  },
}))
vi.mock("@/hooks/community/use-friends", () => ({
  useFriendsPresence: () => ({ online: mocks.onlineFriendIds }),
}))
vi.mock("@/hooks/community/use-invitable-friends", () => ({
  useInvitableFriends: () => ({
    ...mocks.friendsQuery,
    friends: mocks.friendsQuery.friends.map((friend) => ({ ...friend, status: friend.userId && (mocks.onlineUserIds.has(friend.userId) || mocks.onlineFriendIds.includes(friend.userId)) ? "online" : "offline" })),
  }),
}))
vi.mock("@/hooks/community/mutations", () => ({
  useResolveOrCreateInvite: () => () => Promise.resolve({ token: "token" }),
  useCreateOrGetDm: () => ({ mutateAsync: vi.fn() }),
  useAddOwnedBotToServer: () => ({ mutateAsync: vi.fn() }),
}))
vi.mock("@/hooks/community/use-dm-message-sender", () => ({
  useDmMessageSender: () => ({ accept: vi.fn() }),
}))
vi.mock("@/contexts/community/current-user", () => ({
  useCurrentUser: () => ({ id: "viewer", name: "Viewer", avatar: "V" }),
  useOptionalCurrentUserId: () => "viewer",
}))
vi.mock("@/lib/product-analytics", () => ({
  captureProductAnalytics: ({ event }: { event: string }) => {
    if (event === "human_invitation_sent") mocks.trackHumanInvitationSent()
    if (event === "human_invitation_copied") mocks.trackHumanInvitationCopied()
  },
}))
vi.mock("@/components/ui/dialog", async () => {
  const { createElement } = await import("react")
  return {
    Dialog: ({ children }: { children?: React.ReactNode }) => createElement("div", null, children),
    DialogContent: ({ children }: { children?: React.ReactNode }) => createElement("div", null, children),
  }
})
vi.mock("../people-picker", async () => {
  const { createElement } = await import("react")
  return {
    PeoplePickerBody: ({ children, emptyMessage }: { children?: React.ReactNode; emptyMessage?: string }) => createElement("div", { "data-empty-message": emptyMessage }, children),
    PeoplePickerHeader: ({ title }: { title: string }) => createElement("h1", null, title),
    PeoplePickerRowsSkeleton: () => createElement("div"),
    resolvePeoplePickerViewState: () => "ready",
  }
})

import { InviteDialog, InviteFriendRow, awaitCommittedInvite, copyInviteLink } from "./invite-dialog"

const friend: Friend = {
  id: "friend_1",
  userId: "user_1",
  name: "Alice",
  discriminator: "0001",
  avatar: "A",
  avatarVersion: 0,
  status: "online",
  sub: "@Alice#0001",
}

function renderRow({
  rowFriend = friend,
  tokenReady = true,
  friendsReady = tokenReady,
  inviting = false,
  invited = false,
}: {
  rowFriend?: Friend
  tokenReady?: boolean
  friendsReady?: boolean
  inviting?: boolean
  invited?: boolean
} = {}) {
  return renderToStaticMarkup(
    createElement(InviteFriendRow, {
      friend: rowFriend,
      tokenReady,
      friendsReady,
      inviting,
      invited,
      onInvite: () => {},
    }),
  )
}

function withRow(flags: Parameters<typeof renderRow>[0], check: (document: Document) => void) {
  const dom = new JSDOM(renderRow(flags))
  try { check(dom.window.document) } finally { dom.window.close() }
}

describe("InviteFriendRow", () => {
  it("shows Invite while idle", () => {
    withRow({}, document => {
      const button = document.querySelector<HTMLButtonElement>("button")!
      expect(button.textContent).toBe("Invite")
      expect(button.disabled).toBe(false)
      expect(document.querySelector('[aria-label="Sending invite"]')).toBeNull()
    })
  })

  it("shows a spinner and disables only the in-flight row", () => {
    withRow({ inviting: true }, document => {
      const button = document.querySelector<HTMLButtonElement>("button")!
      expect(button.disabled).toBe(true)
      expect(button.getAttribute("aria-busy")).toBe("true")
      expect(button.textContent).toBe("Sending…")
      expect(button.querySelector('[data-slot="spinner"]')).not.toBeNull()
      expect(document.querySelector('[aria-label="Sending invite"]')).not.toBeNull()
    })
  })

  it("shows Invited and stays disabled after success", () => {
    withRow({ invited: true }, document => {
      const button = document.querySelector<HTMLButtonElement>("button")!
      expect(button.textContent).toBe("Invited")
      expect(button.disabled).toBe(true)
    })
  })

  it("renders direct Add states for an owned bot without waiting for tokenReady", () => {
    const ownBot: Friend = {
      ...friend,
      id: "self-bot:bot_1",
      userId: "bot_1",
      name: "Maia",
      discriminator: "6751",
    }
    withRow({ rowFriend: ownBot, tokenReady: false, friendsReady: true }, document => {
      const button = document.querySelector<HTMLButtonElement>("button")!
      expect(button.textContent).toBe("Add")
      expect(button.disabled).toBe(false)
    })
    withRow({ rowFriend: ownBot, tokenReady: false, friendsReady: true, inviting: true }, document => {
      const button = document.querySelector<HTMLButtonElement>("button")!
      expect(button.disabled).toBe(true)
      expect(document.querySelector('[aria-label="Adding bot"]')).not.toBeNull()
    })
    withRow({ rowFriend: ownBot, tokenReady: false, friendsReady: true, invited: true }, document => {
      const button = document.querySelector<HTMLButtonElement>("button")!
      expect(button.textContent).toBe("Added")
      expect(button.disabled).toBe(true)
    })
  })
})

describe("InviteDialog presence", () => {
  beforeEach(() => {
    mocks.onlineUserIds = new Set()
    mocks.onlineFriendIds = []
    mocks.friendsQuery.friends = []
    mocks.friendsQuery.totalFriends = 0
    mocks.friendsQuery.data = { friends: [] }
  })

  function renderDialog() {
    const client = new QueryClient()
    const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(InviteDialog, {
      open: true,
      onOpenChange: () => {},
      serverId: "server_1",
      serverName: "Alook",
    })))
    client.clear()
    return html
  }

  it("says there are no friends yet when the user has none, and all-here only when friends are already members", () => {
    expect(renderDialog()).toContain("You don&#x27;t have any friends to invite yet.")
    mocks.friendsQuery.totalFriends = 2
    expect(renderDialog()).toContain("No friends to invite — everyone you know is already here.")
  })

  it("overlays canonical live presence onto an offline API friend row", () => {
    mocks.onlineUserIds = new Set([friend.userId!])
    mocks.friendsQuery.friends = [{ ...friend, status: "offline" }]
    mocks.friendsQuery.data = { friends: mocks.friendsQuery.friends }

    expect(renderDialog()).toContain('data-presence="online"')
  })

  it("keeps a friend offline when the canonical live set does not contain them", () => {
    mocks.friendsQuery.friends = [{ ...friend, status: "online" }]
    mocks.friendsQuery.data = { friends: mocks.friendsQuery.friends }

    expect(renderDialog()).toContain('data-presence="offline"')
  })

  it("keeps the friend online when reconnect friends refresh wins before server hydration", () => {
    const serverMemberId = "server_member"
    mocks.onlineFriendIds = [friend.userId!]
    mocks.friendsQuery.friends = [{ ...friend, status: "offline" }]
    mocks.friendsQuery.data = { friends: mocks.friendsQuery.friends }

    // Deterministic reconnect order: reset → friends refresh contains the
    // non-member friend → later server hydrate replaces the WS scope.
    mocks.onlineUserIds = new Set()
    mocks.onlineUserIds = new Set([serverMemberId])
    expect(renderDialog()).toContain('data-presence="online"')

    // An exact offline delta patches both sources, so the union does not mask
    // the transition with the older friends snapshot.
    mocks.onlineUserIds = new Set([serverMemberId])
    mocks.onlineFriendIds = []
    expect(renderDialog()).toContain('data-presence="offline"')
  })
})

describe("invite funnel completion boundaries", () => {
  beforeEach(() => {
    mocks.trackHumanInvitationSent.mockClear()
    mocks.trackHumanInvitationCopied.mockClear()
  })

  it("reports sent only after the DM receipt commits", async () => {
    await expect(awaitCommittedInvite({
      accepted: true,
      nonce: "nonce",
      committed: Promise.resolve({ ok: true, message: { id: "message", seq: 1 } }),
    })).resolves.toBeUndefined()

    expect(mocks.trackHumanInvitationSent).toHaveBeenCalledOnce()
  })

  it.each([
    { accepted: false } as const,
    {
      accepted: true,
      nonce: "nonce",
      committed: Promise.resolve({ ok: false as const, error: new Error("commit failed") }),
    } as const,
  ])("does not report sent for rejected or failed receipts", async (receipt) => {
    await expect(awaitCommittedInvite(receipt)).rejects.toThrow()
    expect(mocks.trackHumanInvitationSent).not.toHaveBeenCalled()
  })

  it("reports copied only after clipboard success", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    await copyInviteLink("https://alook.ai/c/invite/token", writeText)

    expect(writeText).toHaveBeenCalledWith("https://alook.ai/c/invite/token")
    expect(mocks.trackHumanInvitationCopied).toHaveBeenCalledOnce()
  })

  it("does not report copied when clipboard rejects", async () => {
    await expect(copyInviteLink(
      "https://alook.ai/c/invite/token",
      vi.fn().mockRejectedValue(new Error("denied")),
    )).rejects.toThrow("denied")
    expect(mocks.trackHumanInvitationCopied).not.toHaveBeenCalled()
  })
})

it("does not count a retired invite owner after the receipt commits", async () => {
  const assert = () => { throw new DOMException("retired", "AbortError") }
  const publish = vi.fn()
  await expect(awaitCommittedInvite({ accepted: true, nonce: "nonce", committed: Promise.resolve({ ok: true, message: { id: "message", seq: 1 } }) }, () => { assert(); publish() })).rejects.toThrow("retired")
  expect(publish).not.toHaveBeenCalled()
})
