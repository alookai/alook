import React from "react"
import { act } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { toastApiError } from "@/lib/api/client"
import { ChannelHeader } from "../channel-header"
import { CommunityPanel } from "../../shell/community-panel"
import { CHANNEL_ERROR_MAP } from "@/lib/community/channels/channel-error-map"
import { ForumChannelSurface } from "./forum-channel-surface"
import { ForumSurface } from "./forum-surface"
import { ConversationActivityContext } from "@/contexts/view-activity"

const mocks = vi.hoisted(() => ({
  createForumThread: vi.fn(),
  updatePostTags: vi.fn(),
  deleteForumThread: vi.fn(),
  pinThread: vi.fn(),
  activeMessageFeed: vi.fn(() => { throw new Error("forum must not initialize an active message feed") }),
}))

vi.mock("@/lib/api/client", () => ({ toastApiError: vi.fn() }))
vi.mock("@/hooks/community/use-channel-message-feed", () => ({
  useChannelMessageFeed: mocks.activeMessageFeed,
}))
vi.mock("@/hooks/community/mutations", () => ({
  useCreateForumThread: () => ({ mutateAsync: mocks.createForumThread }),
  useUpdatePostTags: () => ({
    mutateAsync: mocks.updatePostTags,
    isPending: true,
    variables: { threadId: "post_saving" },
  }),
  useDeleteForumThread: () => ({
    mutate: mocks.deleteForumThread,
    isPending: true,
    variables: { threadId: "post_deleting" },
  }),
  usePinThread: () => ({
    mutate: mocks.pinThread,
  }),
}))
vi.mock("@alook/shared", async (importOriginal) => {
  const original = await importOriginal<typeof import("@alook/shared")>()
  return { ...original, canManageServer: (role: string | undefined) => role === "owner" || role === "admin" }
})
vi.mock("@/components/community/channels/channel-header", () => ({
  ChannelHeader: vi.fn(() => null),
}))
vi.mock("@/components/community/channels/channel-shell", () => ({
  ChannelShell: ({ header, body, panels, dialogs }: {
    header: React.ReactNode
    body: React.ReactNode
    panels?: React.ReactNode
    dialogs?: React.ReactNode
  }) => React.createElement(React.Fragment, null, header, body, panels, dialogs),
}))
vi.mock("@/components/community/shell/community-panel", () => ({
  CommunityPanel: vi.fn(() => React.createElement("community-panel")),
}))
vi.mock("@/components/community/channels/forum/forum-surface", () => ({
  ForumSurface: vi.fn(() => null),
}))

const mockedChannelHeader = vi.mocked(ChannelHeader)
const mockedCommunityPanel = vi.mocked(CommunityPanel)
const mockedForumSurface = vi.mocked(ForumSurface)

function surfaceProps(overrides: Record<string, unknown> = {}) {
  return {
    channelId: "forum_1",
    serverId: "srv_1",
    channelName: "ideas",
    viewer: { id: "viewer_1" },
    viewerRole: "member" as const,
    onNavigateParent: vi.fn(),
    notificationLevel: "Use Server Default" as const,
    onSetNotificationLevel: vi.fn(),
    composerMembers: [],
    composerMentionCandidates: undefined,
    memberPanelProps: { members: [] },
    manageMembersDialog: React.createElement("span", { "data-manage-dialog": true }),
    onOpenPost: vi.fn(),
    onOpenProfile: vi.fn(),
    ...overrides,
  }
}

describe("ForumChannelSurface ownership", () => {
  beforeEach(() => {
    mocks.createForumThread.mockResolvedValue({ threadId: "post_new" })
    mocks.updatePostTags.mockResolvedValue({ tags: ["shipped"] })
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it("owns forum create, tag, delete, permissions, and pending wiring without an active message feed", async () => {
    const props = surfaceProps()
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(React.createElement(ForumChannelSurface, props))
    })

    expect(mocks.activeMessageFeed).not.toHaveBeenCalled()
    expect(mockedChannelHeader.mock.calls.at(-1)![0]).toEqual(expect.objectContaining({
      mobileBack: props.onNavigateParent,
      kind: "forum",
    }))
    expect(mockedChannelHeader.mock.calls.at(-1)![0]).not.toHaveProperty("onBack")
    const forumProps = mockedForumSurface.mock.calls.at(-1)![0]
    expect(forumProps).toEqual(expect.objectContaining({
      forumChannelId: "forum_1",
      members: props.composerMembers,
      mentionCandidates: props.composerMentionCandidates,
      onOpenPost: props.onOpenPost,
      savingTagsFor: "post_saving",
      deletingPost: "post_deleting",
    }))
    const ownPost = {
      id: "post_1",
      authorId: "viewer_1",
      openerMessageId: "opener_1",
      tags: ["bug"],
    } as Parameters<NonNullable<typeof forumProps.canEditPostTags>>[0]
    const otherPost = { ...ownPost, authorId: "other_1" }
    expect(forumProps.canEditPostTags?.(ownPost)).toBe(true)
    expect(forumProps.canEditPostTags?.(otherPost)).toBe(false)
    expect(forumProps.canDeletePost?.(ownPost)).toBe(true)
    expect(forumProps.canDeletePost?.(otherPost)).toBe(false)

    await forumProps.onCreatePost?.({
      nonce: "nonce_1",
      name: "New post",
      content: "Body",
      attachments: [],
      mentionType: "everyone",
    })
    expect(mocks.createForumThread).toHaveBeenCalledWith({
      nonce: "nonce_1",
      channelId: "forum_1",
      name: "New post",
      content: "Body",
      attachments: [],
      mentionType: "everyone",
    })
    expect(props.onOpenPost).toHaveBeenCalledWith("post_new")

    await act(async () => {
      await forumProps.onEditPostTags?.(ownPost, ["shipped"])
    })
    act(() => {
      forumProps.onDeletePost?.(ownPost)
    })
    expect(mocks.updatePostTags).toHaveBeenCalledWith({
      assertActive: expect.any(Function),
      serverId: "srv_1",
      forumChannelId: "forum_1",
      threadId: "post_1",
      openerMessageId: "opener_1",
      previousTags: ["bug"],
      tags: ["shipped"],
    }, expect.any(Object))
    expect(mocks.deleteForumThread).toHaveBeenCalledWith({
      assertActive: expect.any(Function),
      forumChannelId: "forum_1",
      serverId: "srv_1",
      threadId: "post_1",
      openerMessageId: "opener_1",
    }, expect.any(Object))

    act(() => {
      forumProps.onTogglePinPost?.({ ...ownPost, pinnedAt: null })
      forumProps.onTogglePinPost?.({ ...ownPost, tags: ["archived"], pinnedAt: null })
    })
    expect(mocks.pinThread).toHaveBeenCalledExactlyOnceWith({
      assertActive: expect.any(Function),
      serverId: "srv_1",
      parentChannelId: "forum_1",
      channelId: "post_1",
      pinned: true,
    }, expect.any(Object))
    expect(renderer!.container.querySelector('[data-manage-dialog="true"]')).toBeInTheDocument()
  })

  it("keeps other-post permission pending until the qualified viewer role resolves", () => {
    const node = (viewerRole: "admin" | "member" | undefined) => React.createElement(
      ForumChannelSurface, surfaceProps({ viewerRole }),
    )
    const view = render(node(undefined))
    const pending = mockedForumSurface.mock.calls.at(-1)![0]
    const ownPost = {
      id: "own",
      authorId: "viewer_1",
      openerMessageId: "own-opener",
      tags: [],
    } as unknown as Parameters<NonNullable<typeof pending.canEditPostTags>>[0]
    const otherPost = { ...ownPost, id: "other", authorId: "other_1" }
    expect(pending.canEditPostTags?.(ownPost)).toBe(true)
    expect(pending.canDeletePost?.(ownPost)).toBe(true)
    expect(pending.canEditPostTags?.(otherPost)).toBeUndefined()
    expect(pending.canDeletePost?.(otherPost)).toBeUndefined()
    view.rerender(node("member"))
    const denied = mockedForumSurface.mock.calls.at(-1)![0]
    expect(denied.canEditPostTags?.(otherPost)).toBe(false)
    expect(denied.canDeletePost?.(otherPost)).toBe(false)
    view.rerender(node("admin"))
    const allowed = mockedForumSurface.mock.calls.at(-1)![0]
    expect(allowed.canEditPostTags?.(otherPost)).toBe(true)
    expect(allowed.canDeletePost?.(otherPost)).toBe(true)
    view.rerender(node(undefined))
    const retired = mockedForumSurface.mock.calls.at(-1)![0]
    expect(retired.canEditPostTags?.(otherPost)).toBeUndefined()
    expect(retired.canDeletePost?.(otherPost)).toBeUndefined()
  })

  it("allows server managers to edit and delete other authors' posts", () => {
    act(() => {
      render(React.createElement(ForumChannelSurface, surfaceProps({ viewerRole: "admin" })))
    })
    const forumProps = mockedForumSurface.mock.calls.at(-1)![0]
    const otherPost = { id: "post_2", authorId: "other_1", openerMessageId: "opener_2" } as Parameters<NonNullable<typeof forumProps.canEditPostTags>>[0]
    expect(forumProps.canEditPostTags?.(otherPost)).toBe(true)
    expect(forumProps.canDeletePost?.(otherPost)).toBe(true)
  })

  it("gates canEditPostTags on canPost even for the post author or an admin", () => {
    act(() => {
      render(React.createElement(ForumChannelSurface, surfaceProps({ canPost: false, viewerRole: "member" })))
    })
    const memberProps = mockedForumSurface.mock.calls.at(-1)![0]
    const ownPost = { id: "post_1", authorId: "viewer_1", openerMessageId: "opener_1" } as Parameters<NonNullable<typeof memberProps.canEditPostTags>>[0]
    const otherPost = { id: "post_2", authorId: "other_1", openerMessageId: "opener_2" } as Parameters<NonNullable<typeof memberProps.canEditPostTags>>[0]
    expect(memberProps.canEditPostTags?.(ownPost)).toBe(false)
    expect(memberProps.canEditPostTags?.(otherPost)).toBe(false)

    act(() => {
      render(React.createElement(ForumChannelSurface, surfaceProps({ canPost: false, viewerRole: "admin" })))
    })
    const adminProps = mockedForumSurface.mock.calls.at(-1)![0]
    expect(adminProps.canEditPostTags?.(otherPost)).toBe(false)
  })

  it("keeps manager action slots during inactivity while retiring writes and following a real demotion", async () => {
    mocks.updatePostTags.mockImplementation(async ({ assertActive }) => { assertActive(); return { tags: [] } })
    mocks.deleteForumThread.mockImplementation(({ assertActive }) => { assertActive() })
    const node = (active: boolean, viewerRole: "admin" | "member") => React.createElement(
      ConversationActivityContext, { value: active },
      React.createElement(ForumChannelSurface, surfaceProps({ viewerRole })),
    )
    const view = render(node(true, "admin"))
    const activeProps = mockedForumSurface.mock.calls.at(-1)![0]
    const post = {
      id: "other-post",
      authorId: "other",
      openerMessageId: "opener",
      tags: [],
    } as unknown as Parameters<NonNullable<typeof activeProps.canEditPostTags>>[0]
    view.rerender(node(false, "admin"))
    const inactiveProps = mockedForumSurface.mock.calls.at(-1)![0]
    expect(inactiveProps.canEditPostTags?.(post)).toBe(true)
    expect(inactiveProps.canDeletePost?.(post)).toBe(true)
    await expect(inactiveProps.onEditPostTags?.(post, [])).rejects.toMatchObject({ name: "AbortError" })
    expect(() => inactiveProps.onDeletePost?.(post)).toThrow("Retired community view")
    await expect(activeProps.onEditPostTags?.(post, [])).rejects.toMatchObject({ name: "AbortError" })
    expect(() => activeProps.onDeletePost?.(post)).toThrow("Retired community view")
    view.rerender(node(true, "admin"))
    const resumedProps = mockedForumSurface.mock.calls.at(-1)![0]
    expect(resumedProps.canEditPostTags?.(post)).toBe(true)
    await resumedProps.onEditPostTags?.(post, [])
    expect(() => resumedProps.onDeletePost?.(post)).not.toThrow()
    view.rerender(node(true, "member"))
    const demotedProps = mockedForumSurface.mock.calls.at(-1)![0]
    expect(demotedProps.canEditPostTags?.(post)).toBe(false)
    expect(demotedProps.canDeletePost?.(post)).toBe(false)
    const ownPost = { ...post, authorId: "viewer_1" }
    expect(demotedProps.canEditPostTags?.(ownPost)).toBe(true)
    expect(demotedProps.canDeletePost?.(ownPost)).toBe(true)
    mocks.updatePostTags.mockReset()
    mocks.deleteForumThread.mockReset()
  })

  it("returns a rejected tag mutation to the editor so its draft stays retryable", async () => {
    const error = new Error("tag update failed")
    mocks.updatePostTags.mockRejectedValueOnce(error)
    act(() => {
      render(React.createElement(ForumChannelSurface, surfaceProps()))
    })
    const forumProps = mockedForumSurface.mock.calls.at(-1)![0]
    const post = {
      id: "post_1",
      authorId: "viewer_1",
      openerMessageId: "opener_1",
      tags: ["bug"],
    } as Parameters<NonNullable<typeof forumProps.onEditPostTags>>[0]

    await expect(forumProps.onEditPostTags?.(post, ["retry"])).rejects.toBe(error)
  })

  it("resets the right panel when channelId changes without relying on an outer remount", () => {
    const firstProps = surfaceProps()
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(React.createElement(ForumChannelSurface, firstProps))
    })
    act(() => {
      mockedChannelHeader.mock.calls.at(-1)![0].onToggle("members")
    })
    expect(mockedCommunityPanel.mock.calls.at(-1)![0]).toEqual(expect.objectContaining({ kind: "members" }))

    act(() => {
      renderer!.rerender(React.createElement(
        ForumChannelSurface,
        surfaceProps({ channelId: "forum_2", channelName: "roadmap" }),
      ))
    })

    expect(mockedChannelHeader.mock.calls.at(-1)![0].rightPanel).toBeNull()
    expect(mockedCommunityPanel.mock.calls.at(-1)![0]).toEqual(expect.objectContaining({ kind: null, open: false }))
  })

  it("navigates to parent after leaving a private forum channel", async () => {
    const onLeaveChannel = vi.fn().mockResolvedValue(undefined)
    const props = surfaceProps({ canShowLeaveChannel: true, onLeaveChannel })
    act(() => { render(React.createElement(ForumChannelSurface, props)) })
    expect(mockedChannelHeader.mock.calls.at(-1)![0].showLeave).toBe(true)
    await mockedChannelHeader.mock.calls.at(-1)![0].onLeave?.()
    expect(onLeaveChannel).toHaveBeenCalledOnce()
    expect(props.onNavigateParent).toHaveBeenCalledOnce()
  })

  it("wires cached canShowLeaveChannel to ChannelHeader even while live onLeaveChannel is pending", () => {
    const view = render(React.createElement(ForumChannelSurface, surfaceProps({ canShowLeaveChannel: true })))
    expect(mockedChannelHeader.mock.calls.at(-1)![0]).toEqual(expect.objectContaining({
      showLeave: true,
      onLeave: undefined,
    }))
    view.rerender(React.createElement(ForumChannelSurface, surfaceProps({ canShowLeaveChannel: false })))
    expect(mockedChannelHeader.mock.calls.at(-1)![0]).toEqual(expect.objectContaining({
      showLeave: false,
      onLeave: undefined,
    }))
    view.unmount()
  })

  it("calls post.onCreated before onOpenPost and skips both when view retires before resolution", async () => {
    const order: string[] = []
    const onOpenPost = vi.fn((threadId: string) => { order.push(`onOpenPost:${threadId}`) })
    const props = surfaceProps({ onOpenPost })
    act(() => { render(React.createElement(ForumChannelSurface, props)) })
    const forumProps = mockedForumSurface.mock.calls.at(-1)![0]

    await forumProps.onCreatePost?.({
      nonce: "nonce_order",
      name: "Ordered post",
      content: "Body",
      onCreated: () => { order.push("onCreated") },
    })
    expect(order).toEqual(["onCreated", "onOpenPost:post_new"])

    order.length = 0
    onOpenPost.mockClear()
    const controller = new AbortController()
    let retired = false
    const assertActive = Object.assign(() => {
      if (retired) throw new Error("stale view")
    }, { signal: controller.signal })
    mocks.createForumThread.mockImplementationOnce(async () => {
      retired = true
      return { threadId: "post_stale" }
    })
    await expect(forumProps.onCreatePost?.({
      nonce: "nonce_stale",
      name: "Stale post",
      content: "Body",
      assertActive,
      onCreated: () => { order.push("onCreated") },
    })).rejects.toThrow("stale view")
    expect(order).toEqual([])
    expect(onOpenPost).not.toHaveBeenCalled()
  })

  it("emits thread.open error and cancelled telemetry via failAnalyticsTimer when forum creation or post-create assertActive rejects", async () => {
    const { captureAnalyticsBeaconEvents } = await import("@/test/analytics-test-helpers")
    const analytics = captureAnalyticsBeaconEvents()
    try {
      const props = surfaceProps()
      act(() => { render(React.createElement(ForumChannelSurface, props)) })
      const forumProps = mockedForumSurface.mock.calls.at(-1)![0]

      const err = Object.assign(new Error("forum failed"), { status: 500 })
      mocks.createForumThread.mockRejectedValueOnce(err)
      await expect(forumProps.onCreatePost?.({ nonce: "n_err", name: "Fail", content: "Body" })).rejects.toBe(err)

      const abortErr = new DOMException("aborted", "AbortError")
      mocks.createForumThread.mockRejectedValueOnce(abortErr)
      await expect(forumProps.onCreatePost?.({ nonce: "n_abort", name: "Abort", content: "Body" })).rejects.toBe(abortErr)

      // Post-create assertActive AbortError also fails the nav timer instead of leaking it
      let calls = 0
      const postAbort = Object.assign(() => {
        if (++calls > 1) throw new DOMException("retired", "AbortError")
      }, { signal: new AbortController().signal })
      mocks.createForumThread.mockResolvedValueOnce({ threadId: "post_retired" })
      await expect(forumProps.onCreatePost?.({ nonce: "n_retired", name: "Retired", content: "Body", assertActive: postAbort })).rejects.toMatchObject({ name: "AbortError" })

      const events = await analytics.flushAndRead()
      expect(events.map((e) => [e.name, e.surface, e.outcome, e.errorCode])).toEqual([
        ["thread.open", "create", "error", "http_500"],
        ["thread.open", "create", "cancelled", "aborted"],
        ["thread.open", "create", "cancelled", "aborted"],
      ])
    } finally {
      analytics.restore()
    }
  })

  it("mounts per-pane desktop MainBackdrop inside forum body with zero top header offset", async () => {
    const { createThemeScope, ThemeScopeProvider } = await import("@/lib/theme/theme-scope")
    const { registerLoadedThemePack } = await import("@/lib/theme/pack-registry-runtime")
    const { default: festiveLightsPack } = await import("@/lib/theme/packs/festive-lights")
    registerLoadedThemePack("festive-lights", festiveLightsPack)

    const scope = createThemeScope({ scopeId: "forum:festive-lights", packId: "festive-lights", mode: "dark" })
    function WithThemeScope({ children }: { children?: React.ReactNode }) {
      return ThemeScopeProvider({ scope, children: children ?? null })
    }
    let rendered!: ReturnType<typeof render>
    act(() => {
      rendered = render(
        React.createElement(
          WithThemeScope,
          null,
          React.createElement(ForumChannelSurface, surfaceProps()),
        ),
      )
    })

    const backdrop = rendered.container.querySelector<HTMLElement>(
      '[data-slot="community-main-backdrop"]',
    )
    expect(backdrop).not.toBeNull()
    expect(backdrop?.style.getPropertyValue("--alook-main-backdrop-top")).toBe("0px")
    expect(backdrop?.querySelector('[data-theme-decoration="festive-lights-main"]')).not.toBeNull()
  })

  it("emits localized error toasts on tag update, delete, pin, and unpin failures", async () => {
    setLocale("zh-CN", { reload: false })
    try {
      act(() => {
        render(React.createElement(ForumChannelSurface, surfaceProps({ viewerRole: "admin" })))
      })
      const forumProps = mockedForumSurface.mock.calls.at(-1)![0]
      const boom = new Error("boom")
      const post = {
        id: "post_1",
        authorId: "viewer_1",
        openerMessageId: "opener_1",
        tags: [],
        pinnedAt: null,
      }

      await forumProps.onEditPostTags?.(post as never, ["bugs"])
      const tagOpts = mocks.updatePostTags.mock.calls.at(-1)?.[1] as { onError?: (e: unknown) => void }
      tagOpts?.onError?.(boom)
      expect(vi.mocked(toastApiError)).toHaveBeenCalledWith(
        boom,
        m.community_channels_forum_update_tags_failed(),
        { assertActive: expect.any(Function), map: CHANNEL_ERROR_MAP },
      )

      forumProps.onDeletePost?.(post as never)
      const delOpts = mocks.deleteForumThread.mock.calls.at(-1)?.[1] as { onError?: (e: unknown) => void }
      delOpts?.onError?.(boom)
      expect(vi.mocked(toastApiError)).toHaveBeenCalledWith(
        boom,
        m.community_channels_forum_delete_post_failed(),
        { assertActive: expect.any(Function), map: CHANNEL_ERROR_MAP },
      )

      forumProps.onTogglePinPost?.(post as never)
      const pinOpts = mocks.pinThread.mock.calls.at(-1)?.[1] as { onError?: (e: unknown) => void }
      pinOpts?.onError?.(boom)
      expect(vi.mocked(toastApiError)).toHaveBeenCalledWith(
        boom,
        m.community_channels_forum_pin_post_failed(),
        expect.objectContaining({
          assertActive: expect.any(Function),
          map: expect.objectContaining({
            ...CHANNEL_ERROR_MAP,
            thread_pin_limit_reached: expect.any(Function),
          }),
        }),
      )
      const pinMap = (
        vi.mocked(toastApiError).mock.calls.at(-1)?.[2] as {
          map: Record<string, (p?: Record<string, number>) => string>
        }
      ).map
      expect(pinMap.thread_pin_limit_reached!({ limit: 5 })).toBe(
        m.community_shell_err_thread_pin_limit({ limit: 5 }),
      )

      forumProps.onTogglePinPost?.({ ...post, pinnedAt: "2026-01-01T00:00:00Z" } as never)
      const unpinOpts = mocks.pinThread.mock.calls.at(-1)?.[1] as { onError?: (e: unknown) => void }
      unpinOpts?.onError?.(boom)
      expect(vi.mocked(toastApiError)).toHaveBeenCalledWith(
        boom,
        m.community_channels_forum_unpin_post_failed(),
        expect.objectContaining({
          assertActive: expect.any(Function),
          map: expect.objectContaining({
            ...CHANNEL_ERROR_MAP,
            thread_pin_limit_reached: expect.any(Function),
          }),
        }),
      )
    } finally {
      setLocale("en", { reload: false })
    }
  })
})
