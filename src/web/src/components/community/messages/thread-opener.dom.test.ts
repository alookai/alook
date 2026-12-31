import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import React from "react"
import { act, fireEvent, waitFor } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"

import { preloadMessageRichBlocks } from "./message-rich-blocks-lazy"

beforeAll(async () => {
  await Promise.all([
    import("./media/video-attachment-block"),
    preloadMessageRichBlocks(),
  ])
})

const useMessageMock = vi.fn()
const profileState = vi.hoisted(() => ({ name: "Alice", avatar: "A" }))
vi.mock("@/hooks/community/use-message", () => ({
  useMessage: (...args: unknown[]) => useMessageMock(...args),
}))
vi.mock("@/lib/community-db/projections", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/community-db/projections")>(),
  useCanonicalCommunityProfile: (userId?: string) => userId
    ? { id: userId, name: profileState.name, avatar: profileState.avatar }
    : undefined,
}))
vi.mock("@/hooks/use-hover-capable", () => ({ useHoverCapable: () => true }))
vi.mock("./message-reactions", () => ({
  MessageReactions: ({ onToggleReaction }: { onToggleReaction?: (emoji: string) => void }) =>
    React.createElement("button", {
      "data-testid": "mock-opener-reaction",
      onClick: () => onToggleReaction?.("🔥"),
    }, "🔥"),
}))

import { ThreadOpener } from "./thread-opener"
import { attachmentImageFrameStyle } from "./media/attachment-layout"

const DEFAULT_CREATED_AT = "2026-08-08T00:00:00.000Z"

function mockOpenerMessage(
  message: Record<string, unknown>,
  state: Record<string, unknown> = {},
) {
  useMessageMock.mockReturnValue({
    isLoading: false,
    isError: false,
    ...state,
    message: {
      id: "opener_1",
      type: "chat",
      authorId: "user_1",
      authorName: "Alice",
      createdAt: DEFAULT_CREATED_AT,
      ...message,
    },
  })
}

function openerElement(overrides: Partial<React.ComponentProps<typeof ThreadOpener>> = {}) {
  return React.createElement(ThreadOpener, {
    parentMessageId: "opener_1",
    parentChannelId: "parent_1",
    serverId: "server_1",
    viewerUserId: "viewer_1",
    ...overrides,
  })
}

function renderOpenerInAct(overrides: Partial<React.ComponentProps<typeof ThreadOpener>> = {}) {
  let renderer!: ReturnType<typeof render>
  act(() => {
    renderer = render(openerElement(overrides))
  })
  return renderer
}

describe("ThreadOpener image attachment layout", () => {
  it("retries an unavailable opener locally and disables its control while that read is pending", () => {
    const refetch = vi.fn()
    useMessageMock.mockReturnValue({ message: undefined, isLoading: false, isError: true, isFetching: false, refetch })
    const tree = () => React.createElement(ThreadOpener, { parentMessageId: "opener", parentChannelId: "parent", serverId: "server", viewerUserId: "viewer" })
    const view = render(tree())
    fireEvent.click(view.getByRole("button", { name: "Retry message" }))
    expect(refetch).toHaveBeenCalledExactlyOnceWith({ cancelRefetch: false })
    useMessageMock.mockReturnValue({ message: undefined, isLoading: false, isError: true, isFetching: true, refetch })
    view.rerender(tree())
    expect(view.getByRole("button", { name: "Retry message" })).toBeDisabled()
  })

  it.each([
    { label: "background loading", isLoading: true, isError: false },
    { label: "transient refetch error", isLoading: false, isError: true },
  ])("renders a ready canonical opener immediately during $label without reverting to skeleton or error", ({ isLoading, isError }) => {
    useMessageMock.mockReturnValue({
      isLoading,
      isError,
      isFetching: isLoading,
      refetch: vi.fn(),
      message: {
        id: "opener_warm",
        type: "chat",
        authorId: "user_1",
        authorName: "Alice",
        createdAt: "2026-08-08T00:00:00.000Z",
        content: "Warm canonical opener",
      },
    })
    const view = render(React.createElement(ThreadOpener, {
      parentMessageId: "opener_warm",
      parentChannelId: "parent_1",
      serverId: "server_1",
      viewerUserId: "viewer_1",
    }))
    expect(view.getByText("Warm canonical opener")).toBeInTheDocument()
    expect(view.queryByRole("button", { name: "Retry message" })).toBeNull()
    expect(view.container.querySelector('[data-thread-opener="loading"]')).toBeNull()
  })

  afterEach(() => {
    profileState.name = "Alice"
    profileState.avatar = "A"
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it("keeps the full canonical author, exact profile target and original Jump action", () => {
    const authorName = "A long author name Zoë LongUnbrokenName".repeat(4)
    const createdAt = "2026-08-08T00:00:00.000Z"
    profileState.name = authorName
    useMessageMock.mockReturnValue({
      isLoading: false,
      isError: false,
      message: {
        id: "opener_1", type: "chat", authorId: "user_1",
        authorName: "Stale name", createdAt, content: "Original body",
      },
    })
    const onOpenProfile = vi.fn()
    const onJump = vi.fn()
    const renderer = render(React.createElement(ThreadOpener, {
      parentMessageId: "opener_1", parentChannelId: "parent_1", serverId: "server_1",
      viewerUserId: "viewer_1", onOpenProfile, onJump,
    }))
    const author = renderer.getByRole("button", { name: authorName })
    expect(author).toHaveAttribute("title", authorName)
    expect(renderer.queryByText("Stale name")).toBeNull()
    expect(renderer.container.querySelector("[data-message-author-line] time"))
      .toHaveAttribute("datetime", createdAt)
    fireEvent.click(author)
    expect(onOpenProfile).toHaveBeenCalledExactlyOnceWith(
      authorName, expect.objectContaining({ target: author }), undefined, "user_1",
    )
    expect(renderer.getByText("Thread started from")).toBeInTheDocument()
    expect(renderer.getByText("Original body")).toBeInTheDocument()
    fireEvent.click(renderer.getByRole("button", { name: "Jump to message" }))
    expect(onJump).toHaveBeenCalledOnce()
    expect(onOpenProfile).toHaveBeenCalledOnce()
  })

  it.each(["attachment", "Markdown"])("retires a previous opener's $name attempt even when its source is reused", async (kind) => {
    const select = (id: string) => useMessageMock.mockReturnValue({
      isLoading: false,
      isError: false,
      message: {
        id, type: "chat", authorId: "user_1", authorName: "Alice", createdAt: "2026-08-08T00:00:00.000Z",
        content: kind === "Markdown" ? "![Image](/same.png)" : "Image",
        attachments: kind === "attachment" ? [{ kind: "image", name: "same.png", url: "/same.png" }] : undefined,
      },
    })
    const tree = (id: string) => React.createElement(ThreadOpener, {
      parentMessageId: id, parentChannelId: "parent_1", serverId: "server_1", viewerUserId: "viewer_1",
    })
    select("one")
    const renderer = render(tree("one"))
    const current = () => renderer.container.querySelector<HTMLImageElement>('[data-remote-image-kind="content"]')!
    const first = current()
    let finish!: () => void
    const obsolete = new Promise<void>((resolve) => { finish = resolve })
    Object.defineProperties(first, {
      decode: { configurable: true, value: () => obsolete },
      naturalWidth: { configurable: true, value: 320 },
      naturalHeight: { configurable: true, value: 200 },
    })
    fireEvent.load(first)
    renderer.rerender(tree("one"))
    expect(current()).toBe(first)
    select("two")
    renderer.rerender(tree("two"))
    const next = current()
    expect(next).not.toBe(first)
    expect(first.isConnected).toBe(false)
    await act(async () => { finish(); await obsolete })
    expect(next).toHaveAttribute("src", "/same.png")
    expect(next).toHaveAttribute("data-remote-image-state", "pending")
    expect(next).toHaveClass("opacity-0")
  })

  it("renders the full visible reply body in the opener", () => {
    mockOpenerMessage({
      authorName: "Stale Alice",
      content: "@Bob Smith\n**visible** body",
      replyTo: { id: "prior", authorName: "Bob Smith", text: "original" },
    })
    const renderer = renderOpenerInAct()
    const body = renderer.container.querySelector('[data-community-message-body="true"]')!
    expect(body.textContent).toContain("@Bob Smith")
    expect(body).toHaveTextContent("visible")
  })

  it("threads reaction toggles through the live opener surface", () => {
    const onToggleReaction = vi.fn()
    mockOpenerMessage({
      content: "React here",
      reactions: [{ emoji: "🔥", count: 1, me: false, userIds: ["user_1"] }],
    })
    const renderer = renderOpenerInAct({ onToggleReaction })
    fireEvent.click(renderer.getByTestId("mock-opener-reaction"))
    expect(onToggleReaction).toHaveBeenCalledWith("🔥")
  })

  it("keeps a known portrait image intrinsic and constrains it by message width + max height", () => {
    mockOpenerMessage({
      content: "Portrait",
      attachments: [{ kind: "image", name: "portrait.png", url: "/portrait.png", width: 396, height: 702 }],
    })
    const renderer = renderOpenerInAct()
    const image = renderer.container.querySelector("img")!
    expect(image).toHaveAttribute("src", "/portrait.png")
    expect(image).toHaveAttribute("width", "396")
    expect(image).toHaveAttribute("height", "702")
    expect(image.className).toContain("size-full")
    expect(image.className).toContain("absolute")
    const frame = renderer.container.querySelector<HTMLElement>('[data-remote-image-frame="true"]')!
    expect(frame.className).toContain("relative")
    expect(frame.className).toContain("max-w-full")
    expect(frame.className).toContain("sm:[--attachment-image-max-height:240px]")
    expect(attachmentImageFrameStyle(396, 702)).toEqual({
      width: "min(100%, 396px, calc(var(--attachment-image-max-height, 200px) * 396 / 702))",
      aspectRatio: "396/702",
    })
    expect(frame.style.aspectRatio).toBe("396/702")
  })

  it("uses thumbnailUrl for the list image and passes the original on click", () => {
    const onPreviewImage = vi.fn()
    mockOpenerMessage({
      authorId: "u1",
      content: "Photo",
      attachments: [
        { kind: "image", name: "photo.png", url: "/original", thumbnailUrl: "/thumbnail", width: 640, height: 480 },
      ],
    })
    const renderer = renderOpenerInAct({ viewerUserId: undefined, onPreviewImage })
    const image = renderer.container.querySelector("img")!
    expect(image).toHaveAttribute("src", "/thumbnail")
    expect(image).toHaveAttribute("loading", "lazy")
    fireEvent.click(image.closest("[data-remote-image-frame]")!.querySelector("button")!)
    expect(onPreviewImage).toHaveBeenCalledWith({
      key: "opener_1:0",
      originalUrl: "/original",
      thumbnailUrl: "/thumbnail",
      name: "photo.png",
      width: 640,
      height: 480,
      images: [
        {
          key: "opener_1:0",
          originalUrl: "/original",
          thumbnailUrl: "/thumbnail",
          name: "photo.png",
          width: 640,
          height: 480,
        },
      ],
    })
  })

  it("uses the same previewable file card as regular messages", () => {
    const onPreviewAttachment = vi.fn()
    const file = {
      kind: "file" as const,
      name: "notes.md",
      url: "/notes",
      contentType: "text/markdown",
      sizeBytes: 128,
      size: "128 B",
    }
    mockOpenerMessage({ authorId: "u1", content: "Notes", attachments: [file] })
    const renderer = renderOpenerInAct({ viewerUserId: undefined, onPreviewAttachment })
    fireEvent.click(renderer.getByTestId("community-attachment-card-notes.md"))
    expect(onPreviewAttachment).toHaveBeenCalledWith(file)
  })

  it("routes opener video through its paused preview and original playback entry", async () => {
    const media = {
      kind: "file" as const,
      name: "clip.webm",
      url: "/clip",
      contentType: "video/webm",
      sizeBytes: 512,
      size: "512 B",
    }
    mockOpenerMessage({ authorId: "u1", content: "Clip", attachments: [media] })
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
      this.dispatchEvent(new Event("play"))
      return Promise.resolve()
    })
    const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined)
    const load = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined)
    const renderer = renderOpenerInAct({ viewerUserId: undefined })

    try {
      expect(renderer.getByTestId("community-media-block-clip.webm")).toHaveAttribute("data-media-kind", "video")
      await waitFor(() => {
        expect(renderer.container.querySelectorAll("video")).toHaveLength(1)
      })
      const player = renderer.container.querySelector("video")!
      expect(player).toHaveAttribute("src", media.url)
      expect(player.autoplay).toBe(false)
      expect(player.paused).toBe(true)
      Object.defineProperty(player, "duration", { configurable: true, value: 4 })
      fireEvent.loadedMetadata(player)
      fireEvent.seeked(player)
      expect(player.currentTime).toBe(0.1)
      expect(play).not.toHaveBeenCalled()
      await act(async () => fireEvent.click(renderer.getByRole("button", { name: "Play video clip.webm" })))
      expect(play).toHaveBeenCalledOnce()
      expect(play.mock.contexts[0]).toBe(player)
      expect(renderer.container.querySelector("video")).toBe(player)
      expect(renderer.getByRole("button", { name: "Expand video" })).toBeInTheDocument()
    } finally {
      renderer.unmount()
      play.mockRestore()
      pause.mockRestore()
      load.mockRestore()
    }
  })

  it("uses the shared mobile avatar long press without leaking cancelled clicks to profile", async () => {
    vi.useFakeTimers()
    vi.stubGlobal("navigator", { vibrate: vi.fn() })
    mockOpenerMessage({ content: "Thread opener" })
    const onInsertMentionText = vi.fn()
    const onOpenProfile = vi.fn()
    const renderer = renderOpenerInAct({
      onOpenProfile,
      resolveAuthorMentionText: () => "@Alice#0042",
      onInsertMentionText,
    })
    const avatar = renderer.getByLabelText("Open Alice profile; long press to mention")

    fireEvent.pointerDown(avatar, { pointerType: "touch", clientX: 20, clientY: 20 })
    act(() => vi.advanceTimersByTime(500))
    expect(onInsertMentionText).toHaveBeenCalledOnce()
    expect(onInsertMentionText).toHaveBeenCalledWith("@Alice#0042")
    fireEvent.click(avatar)
    expect(onOpenProfile).not.toHaveBeenCalled()

    fireEvent.pointerDown(avatar, { pointerType: "touch", clientX: 20, clientY: 20 })
    fireEvent.pointerCancel(avatar, { pointerType: "touch" })
    fireEvent.click(avatar)
    expect(onOpenProfile).not.toHaveBeenCalled()

    fireEvent.pointerDown(avatar, { pointerType: "touch", clientX: 20, clientY: 20 })
    fireEvent.pointerUp(avatar, { pointerType: "touch" })
    fireEvent.click(avatar)
    expect(onOpenProfile).toHaveBeenCalledOnce()
    act(() => renderer.unmount())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(vi.getTimerCount()).toBe(0)
  })

  it("keeps an active long press alive across mid-hold ThreadOpener re-renders", () => {
    vi.useFakeTimers()
    mockOpenerMessage({ id: "opener_rerender", content: "Thread opener" })
    const onInsertMentionText = vi.fn()
    const onOpenProfile = vi.fn()
    const renderOpener = (mentionText: string) =>
      openerElement({
        parentMessageId: "opener_rerender",
        onOpenProfile,
        resolveAuthorMentionText: () => mentionText,
        onInsertMentionText,
      })
    let renderer!: ReturnType<typeof render>
    act(() => {
      renderer = render(renderOpener("@Alice#0042"))
    })
    const avatar = renderer.getByRole("button", { name: /^Open Alice profile; long press to mention$/ })

    fireEvent.pointerDown(avatar, { pointerType: "touch", pointerId: 7, clientX: 20, clientY: 20 })
    act(() => vi.advanceTimersByTime(250))
    act(() => {
      renderer.rerender(renderOpener("@Alice#0042"))
    })
    act(() => vi.advanceTimersByTime(250))

    expect(onInsertMentionText).toHaveBeenCalledOnce()
    expect(onInsertMentionText).toHaveBeenCalledWith("@Alice#0042")
    fireEvent.pointerUp(avatar, { pointerType: "touch", pointerId: 7 })
    fireEvent.click(avatar)
    expect(onOpenProfile).not.toHaveBeenCalled()
    act(() => renderer.unmount())
  })

  it("guards photo opener avatars and omits long-press mention on own opener avatar while keeping tap-to-profile", () => {
    vi.useFakeTimers()
    profileState.name = "Viewer"
    profileState.avatar = "https://cdn.example.test/viewer.png"
    mockOpenerMessage({ id: "opener_self", authorId: "viewer_1", authorName: "Viewer", content: "Own thread opener" })
    const onInsertMentionText = vi.fn()
    const onOpenProfile = vi.fn()
    const renderer = renderOpenerInAct({
      parentMessageId: "opener_self",
      onOpenProfile,
      resolveAuthorMentionText: (authorId) => (authorId === "viewer_1" ? null : "@Other#0001"),
      onInsertMentionText,
    })
    const avatar = renderer.getByRole("button", { name: /^Open Viewer profile$/ })
    expect(avatar).toHaveClass("rounded-full", "outline-none", "focus-visible:ring-2", "focus-visible:ring-ring")
    const photoImg = avatar.querySelector<HTMLImageElement>('[data-remote-image-kind="identity"]')!
    expect(photoImg).toHaveAttribute("draggable", "false")
    expect(photoImg.className).toContain("pointer-events-none")
    fireEvent.pointerDown(avatar, { pointerType: "touch", pointerId: 3, clientX: 20, clientY: 20 })
    act(() => vi.advanceTimersByTime(500))
    expect(onInsertMentionText).not.toHaveBeenCalled()
    fireEvent.pointerUp(avatar, { pointerType: "touch", pointerId: 3 })
    fireEvent.click(avatar)
    expect(onOpenProfile).toHaveBeenCalledOnce()
    act(() => renderer.unmount())
  })

  it("enables MessageBlockActionBar for embedded markdown blocks in the thread opener", () => {
    mockOpenerMessage({ id: "opener_blocks", content: "| Col |\n| --- |\n| Val |\n\n```ts\nconst x = 1\n```" })
    const renderer = renderOpenerInAct({ parentMessageId: "opener_blocks" })
    expect(renderer.container.querySelectorAll('[data-slot="message-block-action-bar-header"]')).toHaveLength(2)
  })

  it("P2-3: aligns thread-opener image pointerdown sourceKey with onPreviewImage key", async () => {
    const {
      peekAnalyticsTimerToken,
      resetAnalyticsFoundationForTests,
    } = await import("@/lib/analytics-foundation")
    resetAnalyticsFoundationForTests()
    const onPreviewImage = vi.fn()
    mockOpenerMessage({
      id: "opener_img_1",
      content: "Image opener",
      attachments: [{ kind: "image", name: "shot.png", url: "/shot.png", width: 320, height: 240 }],
    })
    const renderer = renderOpenerInAct({ parentMessageId: "opener_img_1", onPreviewImage })
    try {
      const trigger = renderer.getByRole("button", { name: /shot\.png/i })
      fireEvent.pointerDown(trigger, { button: 0 })
      expect(peekAnalyticsTimerToken("media_preview.open", "opener_img_1:0")).toBeGreaterThan(0)
      fireEvent.click(trigger)
      expect(onPreviewImage).toHaveBeenCalledWith(expect.objectContaining({ key: "opener_img_1:0" }))
    } finally {
      renderer.unmount()
      resetAnalyticsFoundationForTests()
    }
  })

  it("localizes deleted author fallback when opener has no authorId and profile is clicked", () => {
    const onOpenProfile = vi.fn()
    mockOpenerMessage({
      id: "opener_del_1",
      authorId: undefined,
      authorName: undefined as unknown as string,
      content: "Orphan opener",
    })
    try {
      setLocale("zh-CN", { reload: false })
      const renderer = renderOpenerInAct({ parentMessageId: "opener_del_1", onOpenProfile })
      const authorBtn = renderer.getByRole("button", { name: m.community_settings_channels_deleted_user() })
      fireEvent.click(authorBtn)
      expect(onOpenProfile).toHaveBeenCalledWith(
        m.community_settings_channels_deleted_user(),
        expect.anything(),
        undefined,
        undefined,
      )
      renderer.unmount()

      mockOpenerMessage({
        id: "opener_del_2",
        authorId: "u_missing_author",
        authorName: undefined as unknown as string,
        content: "Missing author opener",
      })
      const renderer2 = renderOpenerInAct({ parentMessageId: "opener_del_2", onOpenProfile })
      const authorBtn2 = renderer2.getByRole("button", { name: "Alice" })
      fireEvent.click(authorBtn2)
      expect(onOpenProfile).toHaveBeenCalledWith(
        "Alice",
        expect.anything(),
        undefined,
        "u_missing_author",
      )
      renderer2.unmount()
    } finally {
      setLocale("en", { reload: false })
    }
  })
})
