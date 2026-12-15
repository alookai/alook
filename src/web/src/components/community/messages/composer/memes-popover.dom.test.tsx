import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { createElement } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { EMPTY_CHANNEL_REF_STATE } from "@/lib/community/messages/channel-ref-extension"
import { EMPTY_MENTION_STATE } from "@/lib/community/messages/mention-extension"
import { tid } from "@/lib/community/testids"
import type { CommunityMemeResource } from "@/lib/community/memes/types"
import { clearMemeCache } from "@/lib/community/memes/meme-cache"
import { acceptMessageIntent, prepareMessageIntent } from "@/lib/community/messages/message-send-intent"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { ComposerView, type ComposerViewProps } from "./composer-view"
import { MemesPopoverContent } from "./memes-popover-content"

const apiMocks = vi.hoisted(() => ({
  fetchUserMemes: vi.fn(),
  uploadUserMeme: vi.fn(),
  updateUserMemeTag: vi.fn(),
  deleteUserMeme: vi.fn(),
  hoverCapable: true,
  reducedMotion: false,
}))

vi.mock("@/lib/community/memes/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/community/memes/api")>()
  return {
    ...actual,
    fetchUserMemes: (...args: unknown[]) => apiMocks.fetchUserMemes(...args),
    uploadUserMeme: (...args: unknown[]) => apiMocks.uploadUserMeme(...args),
    updateUserMemeTag: (...args: unknown[]) => apiMocks.updateUserMemeTag(...args),
    deleteUserMeme: (...args: unknown[]) => apiMocks.deleteUserMeme(...args),
    collectUserMeme: vi.fn(),
  }
})

vi.mock("@/hooks/use-hover-capable", () => ({
  useHoverCapable: () => apiMocks.hoverCapable,
}))

vi.mock("@/hooks/use-reduced-motion", () => ({
  useReducedMotion: () => apiMocks.reducedMotion,
}))

const sampleMemes: CommunityMemeResource[] = [
  {
    id: "meme_1",
    attachmentId: "att_gif_1",
    sourceHash: "hash_1",
    tag: "cooking",
    contentType: "image/gif",
    size: 48_000,
    width: 320,
    height: 320,
    url: "https://cdn.alook.test/cooking.gif",
    thumbnailUrl: "https://cdn.alook.test/cooking-thumb.webp",
    displayMode: "sticker",
    lastUsedAt: 1765792800000,
    createdAt: 1765706400000,
  },
  {
    id: "meme_2",
    attachmentId: "att_webp_2",
    sourceHash: "hash_2",
    tag: "lgtm",
    contentType: "image/webp",
    size: 24_000,
    width: 320,
    height: 320,
    url: "https://cdn.alook.test/lgtm.webp",
    thumbnailUrl: null,
    displayMode: "sticker",
    lastUsedAt: 1765789200000,
    createdAt: 1765702800000,
  },
]

function createQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
}

function baseComposerProps(overrides: Partial<ComposerViewProps> = {}): ComposerViewProps {
  return {
    isForumThreadBody: false,
    dragging: false,
    onDragEnter: vi.fn(),
    onDragLeave: vi.fn(),
    onDragOver: vi.fn(),
    onDrop: vi.fn(),
    mentionPopup: EMPTY_MENTION_STATE,
    mentionPresentation: { status: "ready" },
    channelRefPopup: EMPTY_CHANNEL_REF_STATE,
    pendingFiles: [],
    removePendingFile: vi.fn(),
    fileInputRef: { current: null },
    onFileSelect: vi.fn(),
    editor: null,
    hideAttach: false,
    showSend: true,
    sendDisabled: true,
    memesTriggerVisible: true,
    onSend: vi.fn(),
    onUploadFile: vi.fn(),
    onSelectMeme: vi.fn(),
    ...overrides,
  }
}

beforeEach(async () => {
  apiMocks.hoverCapable = true
  apiMocks.reducedMotion = false
  apiMocks.fetchUserMemes.mockReset().mockResolvedValue({ memes: sampleMemes })
  apiMocks.uploadUserMeme.mockReset()
  apiMocks.updateUserMemeTag.mockReset().mockImplementation(async ({ id, tag }: { id: string; tag: string }) => ({
    meme: { ...sampleMemes[0]!, id, tag },
  }))
  apiMocks.deleteUserMeme.mockReset().mockImplementation(async (id: string) => ({ deleted: true, id }))
  vi.stubGlobal("caches", undefined)
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 404 })))
  await clearMemeCache()
})

afterEach(async () => {
  await clearMemeCache()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("Option A Sticker trigger and pure Memes popover", () => {
  it("shows Sticker trigger when empty, never fetches on mount, and swaps to Send when text/files exist", () => {
    const queryClient = createQueryClient()
    const view = render(
      createElement(QueryClientProvider, { client: queryClient },
        createElement(ComposerView, baseComposerProps({ memesTriggerVisible: true }))),
    )

    expect(view.getByTestId(tid.composerMemesTrigger)).toBeVisible()
    expect(view.queryByTestId(tid.composerSend)).toBeNull()
    expect(view.queryByRole("button", { name: "Emoji picker" })).toBeNull()
    expect(apiMocks.fetchUserMemes).not.toHaveBeenCalled()

    view.rerender(
      createElement(QueryClientProvider, { client: queryClient },
        createElement(ComposerView, baseComposerProps({ memesTriggerVisible: false, sendDisabled: false }))),
    )

    expect(view.queryByTestId(tid.composerMemesTrigger)).toBeNull()
    expect(view.getByTestId(tid.composerSend)).toBeEnabled()
  })

  it("renders pure Memes grid with static GIF first frame, hover animation, reduced-motion guard, search, tag edit, delete, and instant click send", async () => {
    const queryClient = createQueryClient()
    const onSelectMeme = vi.fn()
    const onClose = vi.fn()

    const view = render(
      createElement(QueryClientProvider, { client: queryClient },
        createElement(MemesPopoverContent, { onSelectMeme, onClose })),
    )

    await waitFor(() => expect(view.getByTestId(tid.memesGrid)).toBeVisible())
    expect(apiMocks.fetchUserMemes).toHaveBeenCalledOnce()
    // Pure Memes panel: zero Emoji tab bar.
    expect(view.queryByRole("tab")).toBeNull()

    const gifTile = view.getByTestId(tid.memeTile("meme_1"))
    const gifImg = gifTile.querySelector("img")!
    expect(gifImg.getAttribute("src")).toBe("https://cdn.alook.test/cooking-thumb.webp")
    expect(gifTile.parentElement?.querySelector('[data-slot="meme-gif-badge"]')).not.toBeNull()

    // Desktop hover swaps GIF tile to animated URL.
    fireEvent.pointerEnter(gifTile.parentElement!)
    await waitFor(() => expect(gifImg.getAttribute("src")).toBe("https://cdn.alook.test/cooking.gif"))
    fireEvent.pointerLeave(gifTile.parentElement!)
    await waitFor(() => expect(gifImg.getAttribute("src")).toBe("https://cdn.alook.test/cooking-thumb.webp"))

    // Tag search filters grid.
    const search = view.getByTestId(tid.memesSearchInput)
    fireEvent.change(search, { target: { value: "lgtm" } })
    expect(view.queryByTestId(tid.memeTile("meme_1"))).toBeNull()
    expect(view.getByTestId(tid.memeTile("meme_2"))).toBeVisible()
    fireEvent.change(search, { target: { value: "" } })

    // Inline 1-word tag edit calls PATCH.
    fireEvent.click(screen.getByRole("button", { name: "Edit tag for cooking" }))
    const tagInput = screen.getByRole("textbox", { name: "Sticker tag" })
    fireEvent.change(tagInput, { target: { value: "chef" } })
    fireEvent.keyDown(tagInput, { key: "Enter" })
    await waitFor(() => expect(apiMocks.updateUserMemeTag).toHaveBeenCalledWith({ id: "meme_1", tag: "chef" }))

    // Delete button calls DELETE without sending sticker.
    fireEvent.click(screen.getByRole("button", { name: "Remove lgtm sticker" }))
    await waitFor(() => expect(apiMocks.deleteUserMeme).toHaveBeenCalledWith("meme_2"))
    expect(onSelectMeme).not.toHaveBeenCalled()

    // Single click sends immediately (zero confirmation) and closes popover.
    fireEvent.click(view.getByTestId(tid.memeTile("meme_1")))
    expect(onSelectMeme).toHaveBeenCalledWith(expect.objectContaining({ id: "meme_1", attachmentId: "att_gif_1" }))
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("prevents iOS zoom on search/tag inputs, keeps search focused on clear, and isolates file drop from composer", async () => {
    const queryClient = createQueryClient()
    const parentDrop = vi.fn()
    apiMocks.uploadUserMeme.mockResolvedValue({
      meme: sampleMemes[0]!,
      deduped: false,
    })

    const view = render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          "div",
          { onDrop: parentDrop },
          createElement(MemesPopoverContent, { onSelectMeme: vi.fn(), onClose: vi.fn() }),
        ),
      ),
    )

    await waitFor(() => expect(view.getByTestId(tid.memesGrid)).toBeVisible())

    const search = view.getByTestId(tid.memesSearchInput) as HTMLInputElement
    expect(search.className).toContain("text-base")
    expect(search.className).toContain("sm:text-sm")
    expect(search.getAttribute("enterkeyhint")).toBe("search")

    search.focus()
    fireEvent.change(search, { target: { value: "cook" } })
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }))
    expect(search.value).toBe("")
    expect(document.activeElement).toBe(search)

    // Tag editor also uses >=16px mobile text-base to prevent iOS zoom.
    fireEvent.click(screen.getByRole("button", { name: "Edit tag for cooking" }))
    const tagInput = screen.getByRole("textbox", { name: "Sticker tag" })
    expect(tagInput.className).toContain("text-base")
    expect(tagInput.className).toContain("sm:text-xs")

    // File drop on memes popover does not bubble up to composer drop handler.
    const file = new File(["gif"], "party.gif", { type: "image/gif" })
    fireEvent.drop(view.getByTestId(tid.memesPopover), {
      dataTransfer: { types: ["Files"], files: [file] },
    })
    expect(parentDrop).not.toHaveBeenCalled()
  })

  it("keeps GIF thumbnail static on hover when prefers-reduced-motion is enabled", async () => {
    apiMocks.reducedMotion = true
    const queryClient = createQueryClient()

    const view = render(
      createElement(QueryClientProvider, { client: queryClient },
        createElement(MemesPopoverContent, { onSelectMeme: vi.fn(), onClose: vi.fn() })),
    )

    await waitFor(() => expect(view.getByTestId(tid.memesGrid)).toBeVisible())
    const gifTile = view.getByTestId(tid.memeTile("meme_1"))
    const gifImg = gifTile.querySelector("img")!

    fireEvent.pointerEnter(gifTile.parentElement!)
    expect(gifImg.getAttribute("src")).toBe("https://cdn.alook.test/cooking-thumb.webp")
  })

  it("sends existing meme attachmentId without calling uploadFileAsync and preserves sticker displayMode", async () => {
    const owner = await createCommunityQueryOwner()
    const runtime = owner.registry.runtime
    const scope = { kind: "channel" as const, id: "cha_1", serverId: "srv_1" }
    const uploadFileAsync = vi.fn()

    let nonce: string | undefined
    act(() => {
      nonce = acceptMessageIntent(runtime, scope, {
        content: "",
        author: { id: "u_1", name: "Alli", avatar: "A" },
        attachments: [{
          file: new File([], "cooking.gif", { type: "image/gif" }),
          previewObjectUrl: "blob:cached-cooking",
          width: 320,
          height: 320,
          existingAttachmentId: "att_gif_1",
          displayMode: "sticker",
        }],
      })
    })
    expect(nonce).toBeTruthy()

    const prepared = await prepareMessageIntent({
      runtime,
      scope,
      nonce: nonce!,
      assertOwner: () => {},
      uploadFileAsync,
      target: { channelId: "cha_1" },
    })

    expect(uploadFileAsync).not.toHaveBeenCalled()
    expect(prepared.ok).toBe(true)
    if (prepared.ok) {
      expect(prepared.attachments).toEqual([
        expect.objectContaining({
          id: "att_gif_1",
          displayMode: "sticker",
          width: 320,
          height: 320,
        }),
      ])
    }
  })
})
