import React from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import { InboxDeckStaggerContext } from "@/hooks/use-deferred-mount"
import { isDocumentCleanForAutoUpdate, registerAutoReloadCleanlinessProbe } from "@/lib/business-schema-lifecycle"
import { subscribeAutoReloadBlockerChanges } from "@/lib/service-worker/auto-reload-guard"
import {
  clearComposerDraft,
  readComposerDraft,
} from "@/lib/community/messages/composer-draft"
import {
  readComposerAttachmentSession,
  resetComposerAttachmentSessionsForTest,
} from "@/lib/community/messages/composer-attachment-session"
import type { SendAttachment } from "@/lib/community/models/message"
import type { Member } from "@/lib/community/models/people"
import { InboxReplyComposer } from "./inbox-reply-composer"

const mocks = vi.hoisted(() => ({
  hasRegistry: true,
  lifecycle: { active: true, generation: 0 },
  composerProps: null as Record<string, unknown> | null,
  restoreDraft: vi.fn(),
  server: vi.fn(),
  serverMembers: vi.fn(),
  channelMembers: vi.fn(),
}))

vi.mock("@/lib/community-db/projections", () => ({
  useOptionalCommunityDbRegistry: () => (
    mocks.hasRegistry
      ? { accountId: "u_me", runtime: { lifecycle: { get: () => mocks.lifecycle } } }
      : null
  ),
}))

vi.mock("@/hooks/community/use-servers", () => ({
  useServer: (...args: unknown[]) => mocks.server(...args),
}))

vi.mock("@/hooks/community/use-server-members", () => ({
  useServerMembers: (...args: unknown[]) => mocks.serverMembers(...args),
}))

vi.mock("@/hooks/community/use-channel-members", () => ({
  useChannelMembers: (...args: unknown[]) => mocks.channelMembers(...args),
}))

vi.mock("../../messages/composer/composer", () => ({
  Composer: React.forwardRef(function StubComposer(props: Record<string, unknown>, ref) {
    mocks.composerProps = props
    React.useImperativeHandle(ref, () => ({
      restoreDraft: mocks.restoreDraft,
    }))
    return React.createElement("div", { "data-testid": "stub-inbox-composer" })
  }),
  preloadComposer: vi.fn(async () => undefined),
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
  mocks.lifecycle = { active: true, generation: 0 }
  mocks.composerProps = null
  mocks.restoreDraft.mockReset().mockReturnValue(true)
  resetComposerAttachmentSessionsForTest()
  clearComposerDraft("u_me:inbox/ch_pub")
  clearComposerDraft("u_me:inbox/ch_other")
  mocks.server.mockReset().mockReturnValue({
    server: null,
    isError: false,
    isFetching: false,
    refetch: vi.fn().mockResolvedValue(undefined),
  })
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

type ComposerTestProps = Partial<React.ComponentProps<typeof InboxReplyComposer>>

function makeChannelComposer(overrides: ComposerTestProps = {}) {
  return (
    <InboxReplyComposer
      {...baseProps()}
      channelId="ch_pub"
      serverId="s1"
      isPrivateChannel={false}
      viewerUserId="u_me"
      channelType="text"
      context="channel"
      {...overrides}
    />
  )
}

describe("InboxReplyComposer mention roster resolution", () => {
  it("loads server members for public channels and excludes the current viewer", () => {
    const view = render(makeChannelComposer())
    expect(mocks.serverMembers).toHaveBeenCalledWith("s1")
    expect(mocks.channelMembers).toHaveBeenCalledWith("ch_pub", false, "s1", "access")
    expect(mocks.composerProps?.members).toEqual([sampleServerMembers[1]])
    expect(mocks.composerProps?.preserveFocusOnSend).toBe(false)
    expect(mocks.composerProps?.disableSlotQuoteTarget).toBe(true)
    expect(mocks.composerProps?.mentionCandidates).toEqual(expect.objectContaining({
      loading: false,
      hasMore: true,
      failed: false,
    }))
    view.unmount()
  })

  it("loads parent channel access roster for private channels and threads inside private channels", () => {
    const view = render(makeChannelComposer({
      channelId: "th_priv",
      parentChannelId: "ch_priv_parent",
      isPrivateChannel: true,
      channelType: "thread",
    }))
    expect(mocks.serverMembers).toHaveBeenCalledWith(null)
    expect(mocks.channelMembers).toHaveBeenCalledWith("ch_priv_parent", true, "s1", "access")
    expect(mocks.composerProps?.members).toEqual([
      expect.objectContaining({ userId: "u_alli", name: "Alli", role: "member" }),
    ])
    expect(mocks.composerProps?.mentionCandidates).toEqual({ loading: false, failed: false })
    view.unmount()
  })

  it("loads group DM members via channel access roster without a serverId", () => {
    const view = render(makeChannelComposer({
      channelId: "grp_1",
      serverId: undefined,
      isPrivateChannel: undefined,
      channelType: "group_dm",
    }))
    expect(mocks.serverMembers).toHaveBeenCalledWith(null)
    expect(mocks.channelMembers).toHaveBeenCalledWith("grp_1", true, null, "access")
    expect(mocks.composerProps?.members).toEqual([
      expect.objectContaining({ userId: "u_alli", name: "Alli" }),
    ])
    view.unmount()
  })

  it("skips member fetches for 1:1 DMs, explicit members overrides, or when no community registry is mounted", () => {
    const dmView = render(<InboxReplyComposer {...baseProps()} channelId="dm_1" context="dm" />)
    expect(mocks.serverMembers).toHaveBeenCalledWith(null)
    expect(mocks.channelMembers).toHaveBeenCalledWith("dm_1", false, undefined, "access")
    expect(mocks.composerProps?.members).toEqual([])
    expect(mocks.composerProps?.mentionCandidates).toBeUndefined()
    dmView.unmount()

    mocks.hasRegistry = false
    const noRegView = render(
      <InboxReplyComposer {...baseProps()} channelId="ch_pub" serverId="s1" context="channel" />,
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
    const view = render(makeChannelComposer({ replyingTo }))
    expect(mocks.composerProps?.draftKey).toBe("inbox/ch_pub")
    const firstReplyingTo = mocks.composerProps?.replyingTo
    expect(firstReplyingTo).toEqual({
      authorId: "u_evan",
      authorName: "Evan You",
      text: "Check the card stack",
    })

    // Rerendering with the same replyingTo reference (e.g. when a new unread arrives) must not allocate a new object.
    view.rerender(makeChannelComposer({ replyingTo }))
    expect(mocks.composerProps?.replyingTo).toBe(firstReplyingTo)

    // Omitting channelId leaves draftKey undefined.
    view.rerender(<InboxReplyComposer {...baseProps()} context="dm" />)
    expect(mocks.composerProps?.draftKey).toBeUndefined()
    view.unmount()
  })

  it("exposes retry, pagination, and search for failed or paginated private channel and group DM rosters", () => {
    const refetch = vi.fn().mockResolvedValue(undefined)
    const loadMore = vi.fn()
    const searchMembers = vi.fn()
    mocks.channelMembers.mockReturnValue({
      members: [],
      loading: false,
      failed: true,
      hasMore: true,
      loadingMore: false,
      isSearching: false,
      searchQuery: "",
      loadMore,
      searchMembers,
      refetch,
    })
    const view = render(makeChannelComposer({
      channelId: "grp_1",
      serverId: undefined,
      isPrivateChannel: undefined,
      channelType: "group_dm",
    }))
    const candidates = mocks.composerProps?.mentionCandidates as {
      failed?: boolean
      hasMore?: boolean
      loadMore?: () => void
      search?: (q: string) => void
      retry?: () => void
    }
    expect(candidates).toMatchObject({ failed: true, hasMore: true, loadMore, search: searchMembers })
    candidates.retry?.()
    expect(refetch).toHaveBeenCalledWith({ cancelRefetch: false })
    view.unmount()
  })

  it("waits on useServer when channel privacy is unknown, surfaces retry on failure, and resolves private roster without leaking server members", () => {
    const serverRefetch = vi.fn().mockResolvedValue(undefined)
    const renderUnknownChannel = () => makeChannelComposer({ channelId: "ch_unknown", isPrivateChannel: null })
    mocks.server.mockReturnValue({ server: null, isError: false, isFetching: true, refetch: serverRefetch })
    const view = render(renderUnknownChannel())
    expect(mocks.server).toHaveBeenCalledWith("s1")
    expect(mocks.serverMembers).toHaveBeenCalledWith(null)
    expect(mocks.channelMembers).toHaveBeenCalledWith("ch_unknown", false, "s1", "access")
    expect(mocks.composerProps?.mentionCandidates).toEqual({ loading: true, failed: false })

    mocks.server.mockReturnValue({ server: null, isError: true, isFetching: false, refetch: serverRefetch })
    view.rerender(renderUnknownChannel())
    const failedCandidates = mocks.composerProps?.mentionCandidates as {
      loading: boolean
      failed: boolean
      retry?: () => void
    }
    expect(failedCandidates).toMatchObject({ loading: false, failed: true })
    failedCandidates.retry?.()
    expect(serverRefetch).toHaveBeenCalledWith({ cancelRefetch: false })

    mocks.server.mockReturnValue({
      server: { categories: [{ private: true, channels: [{ id: "ch_unknown" }] }] },
      isError: false,
      isFetching: false,
      refetch: serverRefetch,
    })
    view.rerender(renderUnknownChannel())
    expect(mocks.serverMembers).toHaveBeenLastCalledWith(null)
    expect(mocks.channelMembers).toHaveBeenLastCalledWith("ch_unknown", true, "s1", "access")
    expect(mocks.composerProps?.members).toEqual([expect.objectContaining({ userId: "u_alli" })])
    view.unmount()
  })

  it("fails closed without leaking server members when server categories do not contain accessChannelId", () => {
    const serverRefetch = vi.fn().mockResolvedValue(undefined)
    mocks.server.mockReturnValue({
      server: { categories: [] },
      isError: false,
      isFetching: false,
      refetch: serverRefetch,
    })
    const view = render(makeChannelComposer({
      channelId: "ch_missing_from_snapshot",
      isPrivateChannel: null,
    }))
    expect(mocks.serverMembers).toHaveBeenCalledWith(null)
    expect(mocks.channelMembers).toHaveBeenCalledWith("ch_missing_from_snapshot", false, "s1", "access")
    expect(mocks.composerProps?.members).toEqual([])
    const candidates = mocks.composerProps?.mentionCandidates as {
      loading: boolean
      failed: boolean
      retry?: () => void
    }
    expect(candidates).toMatchObject({ loading: false, failed: true })
    candidates.retry?.()
    expect(serverRefetch).toHaveBeenCalledWith({ cancelRefetch: false })
    view.unmount()
  })

  it(
    "blocks auto-reload while an Inbox reply/upload is in flight even after popover unmount, and unblocks on settle",
    async () => {
      const unregisterProbe = registerAutoReloadCleanlinessProbe(() => true)
      const observedClean: boolean[] = []
      const unsubChanges = subscribeAutoReloadBlockerChanges(() => {
        observedClean.push(isDocumentCleanForAutoUpdate())
      })
      let resolveSend!: () => void
      const onSend = vi.fn(() => new Promise<void>((resolve) => {
        resolveSend = resolve
      }))
      const view = render(
        <InboxReplyComposer {...baseProps()} channelId="ch_pub" context="dm" onSend={onSend} />,
      )
      try {
        expect(isDocumentCleanForAutoUpdate()).toBe(true)
        const onAcceptSend = mocks.composerProps?.onAcceptSend as (markdown: string) => boolean
        expect(onAcceptSend("Quick reply")).toBe(true)
        expect(onSend).toHaveBeenCalledOnce()
        expect(isDocumentCleanForAutoUpdate()).toBe(false)

        // Closing the Inbox popover (unmounting composer) must NOT drop the in-flight send guard
        view.unmount()
        expect(isDocumentCleanForAutoUpdate()).toBe(false)

        observedClean.length = 0
        await act(async () => {
          resolveSend()
          await Promise.resolve()
        })
        expect(isDocumentCleanForAutoUpdate()).toBe(true)
        expect(observedClean).toContain(true)
      } finally {
        unsubChanges()
        unregisterProbe()
      }
    },
  )

  it("defers mention roster queries and TipTap mount until composer intent when inside InboxDeckStaggerContext", () => {
    const view = render(
      <InboxDeckStaggerContext value={true}>
        {makeChannelComposer()}
      </InboxDeckStaggerContext>,
    )
    // Open frame: 0 member queries and TipTap deferred past 280ms open morph
    expect(mocks.serverMembers).toHaveBeenLastCalledWith(null)
    expect(mocks.channelMembers).toHaveBeenLastCalledWith("ch_pub", false, "s1", "access")
    expect(mocks.composerProps?.deferEditorMount).toBe(true)
    expect(mocks.composerProps?.deferEditorDelayMs).toBe(280)

    // Pointer interaction activates mention roster immediately
    fireEvent.pointerDown(view.getByTestId("stub-inbox-composer"))
    expect(mocks.serverMembers).toHaveBeenLastCalledWith("s1")
    expect(mocks.composerProps?.members).toEqual([sampleServerMembers[1]])
    view.unmount()

    // Explicit replyingTo also activates mention roster immediately
    mocks.serverMembers.mockClear()
    const replyView = render(
      <InboxDeckStaggerContext value={true}>
        {makeChannelComposer({ replyingTo: { id: "m_1", authorName: "Evan You", text: "Hello" } })}
      </InboxDeckStaggerContext>,
    )
    expect(mocks.serverMembers).toHaveBeenLastCalledWith("s1")
    replyView.unmount()
  })

  it("restores text and attachments on send failure whether mounted or unmounted", async () => {
    const attachment: SendAttachment = {
      file: new File(["bytes"], "snap.png", { type: "image/png" }),
      width: 800,
      height: 600,
    }

    // Mounted failure calls ComposerHandle.restoreDraft
    const onSendMounted = vi.fn().mockRejectedValueOnce(new Error("upload failed"))
    const mountedView = render(makeChannelComposer({ onSend: onSendMounted }))
    const acceptMounted = mocks.composerProps?.onAcceptSend as (
      markdown: string,
      attachments?: SendAttachment[],
    ) => boolean
    await act(async () => {
      expect(acceptMounted("Keep this reply", [attachment])).toBe(true)
      await Promise.resolve()
    })
    expect(mocks.restoreDraft).toHaveBeenCalledWith("Keep this reply", [attachment])
    mountedView.unmount()

    // Unmounted failure restores text draft + attachment session for next Inbox open
    let rejectUnmounted!: (err: Error) => void
    const onSendUnmounted = vi.fn(() => new Promise<void>((_res, rej) => { rejectUnmounted = rej }))
    const unmountedView = render(makeChannelComposer({ onSend: onSendUnmounted }))
    const acceptUnmounted = mocks.composerProps?.onAcceptSend as (
      markdown: string,
      attachments?: SendAttachment[],
    ) => boolean
    act(() => {
      expect(acceptUnmounted("Recover after close", [attachment])).toBe(true)
    })
    unmountedView.unmount()
    await act(async () => {
      rejectUnmounted(new Error("network lost"))
      await Promise.resolve()
    })
    expect(readComposerDraft("u_me:inbox/ch_pub")).toEqual({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "Recover after close" }] }],
    })
    expect(readComposerAttachmentSession("u_me:inbox/ch_pub").map((e) => e.file)).toEqual([attachment.file])
  })

  it(
    "blocks cross-channel corruption & post-logout leaks, revokes only blob URLs, and preserves on failed restore",
    async () => {
      const revoked: string[] = []
      const origRevoke = URL.revokeObjectURL
      URL.revokeObjectURL = vi.fn((url: string) => { revoked.push(url) })
      try {
        const videoAtt: SendAttachment = {
          file: new File(["vid"], "clip.mp4", { type: "video/mp4" }),
          previewObjectUrl: "blob:inbox-vid-1",
          thumbnailObjectUrl: "blob:inbox-thumb-1",
        }
        const stickerAtt: SendAttachment = {
          file: new File([], "alook-cooking.gif", { type: "image/gif" }),
          previewObjectUrl: "/api/community/memes/builtin/alook-cooking",
        }

        // 1. Switching channelId mid-send must NOT call restoreDraft or show alert on the new channel
        let rejectSwitch!: (err: Error) => void
        const onSendSwitch = vi.fn(() => new Promise<void>((_res, rej) => { rejectSwitch = rej }))
        const view = render(makeChannelComposer({ channelId: "ch_pub", onSend: onSendSwitch }))
        const acceptSwitch = mocks.composerProps?.onAcceptSend as (
          markdown: string,
          attachments?: SendAttachment[],
        ) => boolean
        act(() => {
          expect(acceptSwitch("For ch_pub", [videoAtt, stickerAtt])).toBe(true)
        })
        view.rerender(makeChannelComposer({ channelId: "ch_other", onSend: onSendSwitch }))
        await act(async () => {
          rejectSwitch(new Error("network drop"))
          await Promise.resolve()
        })
        expect(mocks.restoreDraft).not.toHaveBeenCalled()
        expect(view.queryByRole("alert")).toBeNull()
        expect(readComposerDraft("u_me:inbox/ch_pub")).toEqual({
          type: "doc",
          content: [{ type: "paragraph", content: [{ type: "text", text: "For ch_pub" }] }],
        })
        expect(readComposerAttachmentSession("u_me:inbox/ch_pub").map((e) => e.file)).toEqual([
          videoAtt.file,
          stickerAtt.file,
        ])
        expect(revoked).toEqual(["blob:inbox-vid-1", "blob:inbox-thumb-1"])
        view.unmount()

        // 2. Logout / lifecycle retirement mid-send writes NOTHING to localStorage or attachment session
        clearComposerDraft("u_me:inbox/ch_pub")
        resetComposerAttachmentSessionsForTest()
        let rejectLogout!: (err: Error) => void
        const onSendLogout = vi.fn(() => new Promise<void>((_res, rej) => { rejectLogout = rej }))
        const logoutView = render(makeChannelComposer({ channelId: "ch_pub", onSend: onSendLogout }))
        const acceptLogout = mocks.composerProps?.onAcceptSend as (
          markdown: string,
          attachments?: SendAttachment[],
        ) => boolean
        act(() => {
          expect(acceptLogout("Secret before logout", [videoAtt])).toBe(true)
        })
        mocks.lifecycle = { active: false, generation: 1 }
        logoutView.unmount()
        await act(async () => {
          rejectLogout(new Error("network drop"))
          await Promise.resolve()
        })
        expect(readComposerDraft("u_me:inbox/ch_pub")).toBeNull()
        expect(readComposerAttachmentSession("u_me:inbox/ch_pub")).toEqual([])

        // 3. When restoreDraft returns false on the SAME live scope (user already typed new text),
        // backing draft & attachment storage must NOT be mutated behind the live composer (no ghost files on remount)
        mocks.lifecycle = { active: true, generation: 2 }
        mocks.restoreDraft.mockReturnValue(false)
        const onSendBusy = vi.fn().mockRejectedValueOnce(new Error("upload failed"))
        const busyView = render(makeChannelComposer({ channelId: "ch_pub", onSend: onSendBusy }))
        const acceptBusy = mocks.composerProps?.onAcceptSend as (
          markdown: string,
          attachments?: SendAttachment[],
        ) => boolean
        await act(async () => {
          expect(acceptBusy("Original failed", [videoAtt])).toBe(true)
          await Promise.resolve()
        })
        expect(mocks.restoreDraft).toHaveBeenCalledWith("Original failed", [videoAtt])
        expect(readComposerDraft("u_me:inbox/ch_pub")).toBeNull()
        expect(readComposerAttachmentSession("u_me:inbox/ch_pub")).toEqual([])
        busyView.unmount()

        // 4. Null registry (standalone render): switching channelId still guards against cross-channel corruption
        mocks.hasRegistry = false
        mocks.restoreDraft.mockReset().mockReturnValue(true)
        let rejectStandalone!: (err: Error) => void
        const onSendStandalone = vi.fn(() => new Promise<void>((_res, rej) => { rejectStandalone = rej }))
        const standaloneView = render(makeChannelComposer({ channelId: "ch_pub", onSend: onSendStandalone }))
        const acceptStandalone = mocks.composerProps?.onAcceptSend as (markdown: string) => boolean
        act(() => {
          expect(acceptStandalone("Standalone reply")).toBe(true)
        })
        standaloneView.rerender(makeChannelComposer({ channelId: "ch_other", onSend: onSendStandalone }))
        await act(async () => {
          rejectStandalone(new Error("network drop"))
          await Promise.resolve()
        })
        expect(mocks.restoreDraft).not.toHaveBeenCalled()
        expect(standaloneView.queryByRole("alert")).toBeNull()
        standaloneView.unmount()
      } finally {
        URL.revokeObjectURL = origRevoke
      }
    },
  )
})
