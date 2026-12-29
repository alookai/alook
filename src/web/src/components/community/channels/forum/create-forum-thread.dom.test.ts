/**
 * Server-render probes for CreateForumThread. Composer is mocked because it
 * mounts a real tiptap editor (needs DOM); everything else here is pure JSX
 * that renderToStaticMarkup can walk.
 */
import { beforeEach, describe, it, expect, vi } from "vitest"
import { createElement, useImperativeHandle } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { act, fireEvent, render as renderDom, waitFor } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { isDocumentCleanForAutoUpdate, registerAutoReloadCleanlinessProbe } from "@/lib/business-schema-lifecycle"
import { clearFailedForumTitleDraftWrites, hasFailedForumTitleDraftWrite } from "@/lib/community/forum-title-draft"

const uploadMock = vi.hoisted(() => vi.fn())
const composerResetMock = vi.hoisted(() => vi.fn())
const composerCapture = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }))

vi.mock("../../messages/composer/composer", () => ({
  Composer: (props: Record<string, unknown>) => {
    composerCapture.current = props
    useImperativeHandle(props.ref as React.Ref<unknown>, () => ({
      resetAfterSubmit: composerResetMock,
      focusEditor: vi.fn(),
    }), [])
    return createElement("div", {
      "data-testid": "mock-composer",
      "data-mode": (props.mode as string) ?? "chat",
      "data-send-contract": props.sendContract as string,
      "data-has-deferred-submit": String(typeof props.onDeferredSubmit === "function"),
      "data-enable-memes": String(!!props.enableMemes),
      "data-placeholder": (props.placeholder as string) ?? "",
      onSubmit: props.onDeferredSubmit,
    })
  },
}))

vi.mock("@/lib/api/client", () => ({ apiFetch: (...args: unknown[]) => uploadMock(...args), toastApiError: vi.fn() }))
vi.mock("./forum-post-list", () => ({
  FORUM_LIST_SPACING_CLASS: "px-0 py-2",
  ForumPostList: () => null,
}))

import { CreateForumThread } from "./create-forum-thread"
import { ForumView } from "./forum-view"
let owner: Awaited<ReturnType<typeof createCommunityQueryOwner>>
beforeEach(async () => {
  uploadMock.mockReset()
  composerResetMock.mockReset()
  sessionStorage.clear()
  clearFailedForumTitleDraftWrites()
  owner = await createCommunityQueryOwner()
})

function render(over: Partial<Parameters<typeof CreateForumThread>[0]> = {}) {
  return renderToStaticMarkup(
    createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, retainOwner: true }, createElement(CreateForumThread, {
      forumChannelId: "cha_forum",
      members: [],
      onCancel: () => {},
      onCreatePost: async () => {},
      ...over,
    })),
  )
}

describe("CreateForumThread — copy + structure", () => {
  it("renders the region role + label so keyboard/SR users land in a named region", () => {
    const html = render()
    expect(html).toContain('role="region"')
    expect(html).toContain('aria-label="Create post"')
  })

  it("renders the title placeholder \"New post\" (not the old \"Title\")", () => {
    const html = render()
    expect(html).toContain('placeholder="New post"')
    expect(html).not.toContain('placeholder="Title"')
  })

  it("renders the composer in forumThreadBody mode without memes + the body placeholder", () => {
    const html = render()
    expect(html).toContain('data-testid="mock-composer"')
    expect(html).toContain('data-mode="forumThreadBody"')
    expect(html).toContain('data-send-contract="deferred"')
    expect(html).toContain('data-has-deferred-submit="true"')
    expect(html).toContain('data-enable-memes="false"')
    expect(html).toContain('data-placeholder="What do you want to discuss?"')
  })

  it("renders a Create post footer button that is initially disabled (title + body both empty)", () => {
    const html = render()
    expect(html).toContain("Create post")
    // renderToStaticMarkup emits a bare `disabled` attribute for disabled={true}.
    // Find the button and check `disabled` is present within the same tag.
    const idx = html.indexOf(">Create post<")
    expect(idx).toBeGreaterThan(-1)
    const tagOpen = html.lastIndexOf("<button", idx)
    expect(tagOpen).toBeGreaterThan(-1)
    const tag = html.slice(tagOpen, idx)
    expect(tag).toMatch(/\sdisabled(=|\s|>)/)
  })

  it("does NOT render an emoji picker button or a slug hint", () => {
    const html = render()
    expect(html).not.toContain('aria-label="Emoji picker"')
    // Old surface's SlugHint muted-line copy pattern.
    expect(html).not.toContain("Will be saved as")
  })

  it("renders the Cmd/Ctrl+Enter keyboard hint", () => {
    const html = render()
    expect(html).toContain("⌘/Ctrl")
    expect(html).toContain("⏎")
  })

  it("caps the title input at MAX_CHANNEL_NAME_LENGTH", () => {
    const html = render()
    // MAX_CHANNEL_NAME_LENGTH = 100
    expect(html).toContain('maxLength="100"')
  })

  it("renders the X cancel button with the correct aria-label", () => {
    const html = render()
    expect(html).toContain('aria-label="Cancel post"')
  })

  it("keeps server hasThumbnail in the forum upload cache across create retry", async () => {
    const onCreatePost = vi.fn()
      .mockRejectedValueOnce(new Error("create failed"))
      .mockResolvedValueOnce(undefined)
    uploadMock.mockResolvedValue({
      id: "att_thumb",
      filename: "photo.png",
      contentType: "image/png",
      size: 8,
      hasThumbnail: true,
    })
    const file = new File(["original"], "photo.png", { type: "image/png" })
    const thumbnailBlob = new Blob(["thumbnail"], { type: "image/jpeg" })
    const renderer = renderDom(createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, retainOwner: true }, createElement(CreateForumThread, {
      forumChannelId: "cha_forum",
      members: [],
      onCancel: () => {},
      onCreatePost,
    })))
    fireEvent.change(renderer.getByPlaceholderText("New post"), { target: { value: "Post" } })
    act(() => (composerCapture.current?.onDirty as (dirty: boolean) => void)(true))
    const attachments = [{ file, thumbnailBlob, width: 640, height: 480 }]
    const submit = composerCapture.current?.onDeferredSubmit as (
      text: string,
      attachments: unknown[],
      reply: undefined,
    ) => Promise<void>

    await act(async () => {
      await submit("photo", attachments, undefined)
    })
    await waitFor(() => {
      expect(onCreatePost).toHaveBeenCalledOnce()
      expect(owner.client.getMutationCache().findAll({ mutationKey: ["community", "forum-compose"], status: "pending" })).toHaveLength(0)
    })
    await act(async () => {
      await submit("photo", attachments, undefined)
    })
    await waitFor(() => expect(onCreatePost).toHaveBeenCalledTimes(2))

    expect(uploadMock).toHaveBeenCalledTimes(1)
    expect(uploadMock).toHaveBeenCalledWith("/api/community/channels/cha_forum/attachments", expect.objectContaining({ body: expect.any(FormData), authenticationAccount: "viewer", signal: expect.any(AbortSignal) }))
    expect(uploadMock.mock.calls[0][1].body.get("thumbnail")).toMatchObject({ size: thumbnailBlob.size, type: "image/jpeg" })
    expect(onCreatePost).toHaveBeenCalledTimes(2)
    for (const [post] of onCreatePost.mock.calls) {
      expect(post.attachments).toEqual([expect.objectContaining({ hasThumbnail: true })])
    }
  })

  it("closes immediately when empty and prompts before discarding unsaved forum post drafts", () => {
    const onCancel = vi.fn()
    const renderer = renderDom(createElement(
      CommunityTestProvider,
      { client: owner.client, registry: owner.registry, retainOwner: true },
      createElement(CreateForumThread, {
        forumChannelId: "cha_forum",
        members: [],
        onCancel,
        onCreatePost: async () => {},
      }),
    ))

    // Empty composer closes immediately on X and Escape.
    fireEvent.click(renderer.getByRole("button", { name: "Cancel post" }))
    expect(onCancel).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(renderer.getByRole("region", { name: "Create post" }), { key: "Escape" })
    expect(onCancel).toHaveBeenCalledTimes(2)

    // Typing a title triggers the discard confirmation on X and Escape.
    const titleInput = renderer.getByPlaceholderText("New post")
    fireEvent.change(titleInput, { target: { value: "Release notes" } })
    fireEvent.click(renderer.getByRole("button", { name: "Cancel post" }))
    expect(onCancel).toHaveBeenCalledTimes(2)
    expect(renderer.getByText("Discard unsaved changes?")).toBeInTheDocument()

    fireEvent.click(renderer.getByRole("button", { name: "Keep editing" }))
    expect(titleInput).toHaveValue("Release notes")
    expect(onCancel).toHaveBeenCalledTimes(2)

    // Body-only dirty state also prompts on Escape, then closes on Discard.
    fireEvent.change(titleInput, { target: { value: "" } })
    act(() => (composerCapture.current?.onDirty as (dirty: boolean) => void)(true))
    fireEvent.keyDown(renderer.getByRole("region", { name: "Create post" }), { key: "Escape" })
    expect(renderer.getByText("Discard unsaved changes?")).toBeInTheDocument()
    fireEvent.click(renderer.getByRole("button", { name: "Discard" }))
    expect(onCancel).toHaveBeenCalledTimes(3)
  })

  it("closes and resets forum composer via onCreated before navigation retires the view without stealing focus", async () => {
    const events: string[] = []
    const renderer = renderDom(createElement(
      CommunityTestProvider,
      { client: owner.client, registry: owner.registry, retainOwner: true },
      createElement(ForumView, {
        forumChannelId: "cha_forum_retained",
        members: [],
        posts: [],
        tag: "All",
        onTagChange: () => {},
        onOpenPost: () => {},
        onCreatePost: async (post) => {
          post.onCreated?.()
          events.push("opened")
          // Simulate route navigation retiring the view source while #parent stays mounted.
          owner.registry.cleanup()
        },
      }),
    ))

    fireEvent.click(renderer.getByTestId("community-forum-new-post"))
    const titleInput = renderer.getByPlaceholderText("New post")
    fireEvent.change(titleInput, { target: { value: "Retained parent post" } })
    fireEvent.blur(titleInput)
    expect(sessionStorage.getItem("c-forum-title:cha_forum_retained")).toBe("Retained parent post")
    act(() => (composerCapture.current?.onDirty as (dirty: boolean) => void)(true))

    const submit = composerCapture.current?.onDeferredSubmit as (
      text: string,
      attachments: unknown[],
      reply: undefined,
    ) => Promise<void>
    await act(async () => {
      await submit("Shortcut body", [], undefined)
    })
    await act(async () => {
      await Promise.resolve()
    })

    expect(events).toEqual(["opened"])
    expect(composerResetMock).toHaveBeenCalledTimes(1)
    expect(sessionStorage.getItem("c-forum-title:cha_forum_retained")).toBeNull()
    expect(renderer.queryByRole("region", { name: "Create post" })).toBeNull()
    // Closing after submit must NOT steal focus to the New Post trigger.
    const newPostBtn = renderer.getByTestId("community-forum-new-post")
    expect(document.activeElement).not.toBe(newPostBtn)

    // Explicit Cancel still restores focus to the New Post trigger.
    fireEvent.click(newPostBtn)
    fireEvent.click(renderer.getByRole("button", { name: "Cancel post" }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(renderer.queryByRole("region", { name: "Create post" })).toBeNull()
    expect(document.activeElement).toBe(renderer.getByTestId("community-forum-new-post"))
    renderer.unmount()
  })

  it("vetoes auto-reload on title-only draft with failed sessionStorage write and clears veto on discard", async () => {
    const unregisterProbe = registerAutoReloadCleanlinessProbe(() => !hasFailedForumTitleDraftWrite("cha_forum_veto"))
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError")
    })
    const renderer = renderDom(createElement(
      CommunityTestProvider,
      { client: owner.client, registry: owner.registry, retainOwner: true },
      createElement(ForumView, {
        forumChannelId: "cha_forum_veto",
        members: [],
        posts: [],
        tag: "All",
        onTagChange: () => {},
        onOpenPost: () => {},
        onCreatePost: async () => {},
      }),
    ))
    try {
      expect(isDocumentCleanForAutoUpdate()).toBe(true)
      fireEvent.click(renderer.getByTestId("community-forum-new-post"))
      const titleInput = renderer.getByPlaceholderText("New post")
      fireEvent.change(titleInput, { target: { value: "Title only draft" } })
      fireEvent.blur(titleInput)
      expect(hasFailedForumTitleDraftWrite("cha_forum_veto")).toBe(true)
      expect(isDocumentCleanForAutoUpdate()).toBe(false)

      fireEvent.click(renderer.getByRole("button", { name: "Cancel post" }))
      fireEvent.click(renderer.getByRole("button", { name: /discard/i }))
      await waitFor(() => expect(renderer.queryByRole("region", { name: "Create post" })).toBeNull())
      expect(hasFailedForumTitleDraftWrite("cha_forum_veto")).toBe(false)
      expect(isDocumentCleanForAutoUpdate()).toBe(true)
    } finally {
      setItemSpy.mockRestore()
      renderer.unmount()
      unregisterProbe()
    }
  })

  it("vetoes auto-reload while a forum post submission is in flight", async () => {
    const unregisterProbe = registerAutoReloadCleanlinessProbe(() => !hasFailedForumTitleDraftWrite("cha_forum_submit"))
    let resolveSubmit!: () => void
    const renderer = renderDom(createElement(
      CommunityTestProvider,
      { client: owner.client, registry: owner.registry, retainOwner: true },
      createElement(ForumView, {
        forumChannelId: "cha_forum_submit",
        members: [],
        posts: [],
        tag: "All",
        onTagChange: () => {},
        onOpenPost: () => {},
        onCreatePost: () => new Promise<void>((resolve) => { resolveSubmit = resolve }),
      }),
    ))
    try {
      fireEvent.click(renderer.getByTestId("community-forum-new-post"))
      fireEvent.change(renderer.getByPlaceholderText("New post"), { target: { value: "Submitting post" } })
      act(() => (composerCapture.current?.onDirty as (dirty: boolean) => void)(true))
      const submit = composerCapture.current?.onDeferredSubmit as (text: string, attachments: unknown[], reply: undefined) => void
      act(() => { submit("Body text", [], undefined) })
      await waitFor(() => expect(resolveSubmit).toBeTypeOf("function"))
      expect(isDocumentCleanForAutoUpdate()).toBe(false)

      await act(async () => {
        resolveSubmit()
        await Promise.resolve()
      })
      await waitFor(() => expect(isDocumentCleanForAutoUpdate()).toBe(true))
    } finally {
      renderer.unmount()
      unregisterProbe()
    }
  })

  it("ignores Escape during IME (keyCode 229) and defers title draft writes until compositionend or blur", () => {
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem")
    const renderer = renderDom(createElement(
      CommunityTestProvider,
      { client: owner.client, registry: owner.registry, retainOwner: true },
      createElement(ForumView, {
        forumChannelId: "cha_forum_ime",
        members: [],
        posts: [],
        tag: "All",
        onTagChange: () => {},
        onOpenPost: () => {},
        onCreatePost: async () => {},
      }),
    ))
    try {
      fireEvent.click(renderer.getByTestId("community-forum-new-post"))
      const titleInput = renderer.getByPlaceholderText("New post")
      setItemSpy.mockClear()

      fireEvent.compositionStart(titleInput)
      fireEvent.change(titleInput, { target: { value: "ni" } })
      fireEvent.keyDown(titleInput, { key: "Escape", keyCode: 229 })
      expect(renderer.getByRole("region", { name: "Create post" })).toBeVisible()
      expect(setItemSpy).not.toHaveBeenCalled()

      fireEvent.compositionEnd(titleInput)
      fireEvent.blur(titleInput)
      expect(setItemSpy).toHaveBeenCalledTimes(1)

      // Abrupt blur mid-composition without compositionend still resets state and persists draft.
      setItemSpy.mockClear()
      fireEvent.compositionStart(titleInput)
      fireEvent.change(titleInput, { target: { value: "abrupt-ime-title" } })
      expect(setItemSpy).not.toHaveBeenCalled()
      fireEvent.blur(titleInput)
      expect(setItemSpy).toHaveBeenCalledTimes(1)
      expect(sessionStorage.getItem("c-forum-title:cha_forum_ime")).toBe("abrupt-ime-title")
    } finally {
      setItemSpy.mockRestore()
      renderer.unmount()
    }
  })
})
