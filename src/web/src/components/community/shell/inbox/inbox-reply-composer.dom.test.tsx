import React from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { render } from "@/test/react-dom-harness"
import type { Member } from "@/lib/community/models/people"
import { InboxReplyComposer } from "./inbox-reply-composer"

const mocks = vi.hoisted(() => ({
  hasRegistry: true,
  composerProps: null as Record<string, unknown> | null,
  serverMembers: vi.fn(),
  channelMembers: vi.fn(),
}))

vi.mock("@/lib/community-db/projections", () => ({
  useOptionalCommunityDbRegistry: () => (mocks.hasRegistry ? {} : null),
}))

vi.mock("@/hooks/community/use-server-members", () => ({
  useServerMembers: (...args: unknown[]) => mocks.serverMembers(...args),
}))

vi.mock("@/hooks/community/use-channel-members", () => ({
  useChannelMembers: (...args: unknown[]) => mocks.channelMembers(...args),
}))

vi.mock("../../messages/composer/composer", () => ({
  Composer: React.forwardRef(function StubComposer(props: Record<string, unknown>, _ref) {
    mocks.composerProps = props
    return React.createElement("div", { "data-testid": "stub-inbox-composer" })
  }),
}))

const sampleServerMembers: Member[] = [
  { id: "m_me", userId: "u_me", name: "Gus", discriminator: "1813", avatar: "G", avatarVersion: 0, sub: "", status: "online", role: "owner", kind: "human" },
  { id: "m_evan", userId: "u_evan", name: "Evan You", discriminator: "6524", avatar: "E", avatarVersion: 0, sub: "", status: "online", role: "member", kind: "bot" },
]

const sampleAccessMembers = [
  { id: "m_me", userId: "u_me", name: "Gus", discriminator: "1813", avatar: "G", avatarVersion: 0, sub: "", status: "online" as const, role: "owner" as const, kind: "human" as const },
  { id: "m_alli", userId: "u_alli", name: "Alli", discriminator: "6011", avatar: "A", avatarVersion: 0, sub: "", status: "online" as const, role: null, kind: "bot" as const },
]

beforeEach(() => {
  mocks.hasRegistry = true
  mocks.composerProps = null
  mocks.serverMembers.mockReset().mockReturnValue({
    members: sampleServerMembers,
    loading: false,
    loadingMore: false,
    hasMore: true,
    failed: false,
    searchQuery: "",
    searchStatus: "idle",
    loadMore: vi.fn(),
    refresh: vi.fn(),
    searchMembers: vi.fn(),
  })
  mocks.channelMembers.mockReset().mockReturnValue({
    members: sampleAccessMembers,
    loading: false,
    failed: false,
  })
})

function baseProps() {
  return {
    channel: "gus-uiux",
    placeholder: "Reply",
    inputTestId: "in",
    sendTestId: "send",
    onSend: vi.fn().mockResolvedValue(undefined),
  }
}

describe("InboxReplyComposer mention roster resolution", () => {
  it("loads server members for public channels and excludes the current viewer", () => {
    const view = render(
      <InboxReplyComposer
        {...baseProps()}
        channelId="ch_pub"
        serverId="s1"
        viewerUserId="u_me"
        channelType="text"
        context="channel"
      />,
    )
    expect(mocks.serverMembers).toHaveBeenCalledWith("s1")
    expect(mocks.channelMembers).toHaveBeenCalledWith("ch_pub", false, "s1", "access")
    expect(mocks.composerProps?.members).toEqual([sampleServerMembers[1]])
    expect(mocks.composerProps?.mentionCandidates).toEqual(expect.objectContaining({
      loading: false,
      hasMore: true,
      failed: false,
    }))
    view.unmount()
  })

  it("loads parent channel access roster for private channels and threads inside private channels", () => {
    const view = render(
      <InboxReplyComposer
        {...baseProps()}
        channelId="th_priv"
        parentChannelId="ch_priv_parent"
        serverId="s1"
        isPrivateChannel
        viewerUserId="u_me"
        channelType="thread"
        context="channel"
      />,
    )
    expect(mocks.serverMembers).toHaveBeenCalledWith(null)
    expect(mocks.channelMembers).toHaveBeenCalledWith("ch_priv_parent", true, "s1", "access")
    expect(mocks.composerProps?.members).toEqual([
      expect.objectContaining({ userId: "u_alli", name: "Alli", role: "member" }),
    ])
    expect(mocks.composerProps?.mentionCandidates).toEqual({ loading: false, failed: false })
    view.unmount()
  })

  it("loads group DM members via channel access roster without a serverId", () => {
    const view = render(
      <InboxReplyComposer
        {...baseProps()}
        channelId="grp_1"
        viewerUserId="u_me"
        channelType="group_dm"
        context="channel"
      />,
    )
    expect(mocks.serverMembers).toHaveBeenCalledWith(null)
    expect(mocks.channelMembers).toHaveBeenCalledWith("grp_1", true, undefined, "access")
    expect(mocks.composerProps?.members).toEqual([
      expect.objectContaining({ userId: "u_alli", name: "Alli" }),
    ])
    view.unmount()
  })

  it("skips member fetches for 1:1 DMs, explicit members overrides, or when no community registry is mounted", () => {
    const dmView = render(
      <InboxReplyComposer
        {...baseProps()}
        channelId="dm_1"
        context="dm"
      />,
    )
    expect(mocks.serverMembers).toHaveBeenCalledWith(null)
    expect(mocks.channelMembers).toHaveBeenCalledWith("dm_1", false, undefined, "access")
    expect(mocks.composerProps?.members).toEqual([])
    expect(mocks.composerProps?.mentionCandidates).toBeUndefined()
    dmView.unmount()

    mocks.hasRegistry = false
    const noRegView = render(
      <InboxReplyComposer
        {...baseProps()}
        channelId="ch_pub"
        serverId="s1"
        context="channel"
      />,
    )
    expect(mocks.composerProps?.members).toEqual([])
    expect(mocks.composerProps?.mentionCandidates).toBeUndefined()
    noRegView.unmount()
  })

  it("scopes composer draftKey per inbox channel and keeps replyingTo object identity stable across rerenders", () => {
    const replyingTo = {
      id: "m_1",
      authorId: "u_evan",
      authorName: "Evan You",
      text: "Check the card stack",
    }
    const view = render(
      <InboxReplyComposer
        {...baseProps()}
        channelId="ch_pub"
        serverId="s1"
        viewerUserId="u_me"
        channelType="text"
        context="channel"
        replyingTo={replyingTo}
      />,
    )
    expect(mocks.composerProps?.draftKey).toBe("inbox/ch_pub")
    const firstReplyingTo = mocks.composerProps?.replyingTo
    expect(firstReplyingTo).toEqual({
      authorId: "u_evan",
      authorName: "Evan You",
      text: "Check the card stack",
    })

    // Rerendering with the same replyingTo reference (e.g. when a new unread arrives) must not allocate a new object.
    view.rerender(
      <InboxReplyComposer
        {...baseProps()}
        channelId="ch_pub"
        serverId="s1"
        viewerUserId="u_me"
        channelType="text"
        context="channel"
        replyingTo={replyingTo}
      />,
    )
    expect(mocks.composerProps?.replyingTo).toBe(firstReplyingTo)

    // Omitting channelId leaves draftKey undefined.
    view.rerender(
      <InboxReplyComposer
        {...baseProps()}
        context="dm"
      />,
    )
    expect(mocks.composerProps?.draftKey).toBeUndefined()
    view.unmount()
  })
})
