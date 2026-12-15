import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { createElement } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MAX_MEME_TAG_LENGTH, type CommunityMemeResource } from "@alook/shared"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { EMPTY_CHANNEL_REF_STATE } from "@/lib/community/messages/channel-ref-extension"
import { EMPTY_MENTION_STATE } from "@/lib/community/messages/mention-extension"
import { tid } from "@/lib/community/testids"
import { acceptMessageIntent, prepareMessageIntent } from "@/lib/community/messages/message-send-intent"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { ComposerView, type ComposerViewProps } from "./composer-view"
import { MemesPopoverContent } from "./memes-popover-content"

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  hoverCapable: true,
  reducedMotion: false,
}))

vi.mock("@/lib/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api/client")>()
  return { ...actual, apiFetch: (...args: unknown[]) => mocks.apiFetch(...args) }
})

vi.mock("@/hooks/use-hover-capable", () => ({ useHoverCapable: () => mocks.hoverCapable }))
vi.mock("@/hooks/use-reduced-motion", () => ({ useReducedMotion: () => mocks.reducedMotion }))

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

beforeEach(() => {
  mocks.hoverCapable = true
  mocks.reducedMotion = false
  mocks.apiFetch.mockReset().mockImplementation(async (path: string, opts?: { method?: string; body?: unknown }) => {
    const method = opts?.method ?? "GET"
    if (path === "/api/community/memes" && method === "GET") return { memes: sampleMemes }
    if (path.startsWith("/api/community/memes/") && method === "PATCH") {
      const id = path.split("/").pop()!
      const { tag } = JSON.parse(String(opts?.body ?? "{}")) as { tag: string }
      return { meme: { ...sampleMemes[0]!, id, tag } }
    }
    if (path.startsWith("/api/community/memes/") && method === "DELETE") {
      return { deleted: true, id: path.split("/").pop()! }
    }
    return { meme: sampleMemes[0]!, deduped: false }
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("Option A Sticker trigger and pure Memes popover", () => {
  it("shows Sticker and Send side-by-side at rest and while typing, without fetching on mount", () => {
    const queryClient = createQueryClient()
    const view = render(
      createElement(QueryClientProvider, { client: queryClient },
        createElement(ComposerView, baseComposerProps({ memesTriggerVisible: true, sendDisabled: true }))),
    )

    expect(view.getByTestId(tid.composerMemesTrigger)).toBeVisible()
    expect(view.getByTestId(tid.composerMemesTrigger)).toBeEnabled()
    expect(view.getByTestId(tid.composerSend)).toBeVisible()
    expect(view.getByTestId(tid.composerSend)).toBeDisabled()
    expect(view.queryByRole("button", { name: "Emoji picker" })).toBeNull()
    expect(mocks.apiFetch).not.toHaveBeenCalled()

    view.rerender(
      createElement(QueryClientProvider, { client: queryClient },
        createElement(ComposerView, baseComposerProps({ memesTriggerVisible: true, sendDisabled: false }))),
    )

    expect(view.getByTestId(tid.composerMemesTrigger)).toBeVisible()
    expect(view.getByTestId(tid.composerSend)).toBeEnabled()
  })

  it("renders pure Memes grid with static GIF first frame, hover animation, search, tag edit (clamped to 64 chars), delete, and instant click send", async () => {
    const queryClient = createQueryClient()
    const onSelectMeme = vi.fn()
    const onClose = vi.fn()

    const view = render(
      createElement(QueryClientProvider, { client: queryClient },
        createElement(MemesPopoverContent, { onSelectMeme, onClose })),
    )

    await waitFor(() => expect(view.getByTestId(tid.memesGrid)).toBeVisible())
    expect(mocks.apiFetch).toHaveBeenCalledWith("/api/community/memes", expect.objectContaining({ method: "GET" }))
    expect(view.queryByRole("tab")).toBeNull()

    const gifTile = view.getByTestId(tid.memeTile("meme_1"))
    const gifImg = gifTile.querySelector("img")!
    expect(gifImg.getAttribute("src")).toBe("https://cdn.alook.test/cooking-thumb.webp")
    expect(gifTile.parentElement?.querySelector('[data-slot="meme-gif-badge"]')).not.toBeNull()

    fireEvent.pointerEnter(gifTile.parentElement!)
    await waitFor(() => expect(gifImg.getAttribute("src")).toBe("https://cdn.alook.test/cooking.gif"))
    fireEvent.pointerLeave(gifTile.parentElement!)
    await waitFor(() => expect(gifImg.getAttribute("src")).toBe("https://cdn.alook.test/cooking-thumb.webp"))

    const search = view.getByTestId(tid.memesSearchInput)
    fireEvent.change(search, { target: { value: "lgtm" } })
    expect(view.queryByTestId(tid.memeTile("meme_1"))).toBeNull()
    expect(view.getByTestId(tid.memeTile("meme_2"))).toBeVisible()
    fireEvent.change(search, { target: { value: "" } })

    fireEvent.click(screen.getByRole("button", { name: "Edit tag for cooking" }))
    const tagInput = screen.getByRole("textbox", { name: "Sticker tag" })
    fireEvent.change(tagInput, { target: { value: `  ${"a".repeat(MAX_MEME_TAG_LENGTH + 10)}  ` } })
    fireEvent.keyDown(tagInput, { key: "Enter" })
    await waitFor(() =>
      expect(mocks.apiFetch).toHaveBeenCalledWith("/api/community/memes/meme_1", {
        method: "PATCH",
        body: JSON.stringify({ tag: "a".repeat(MAX_MEME_TAG_LENGTH) }),
      }),
    )

    fireEvent.click(screen.getByRole("button", { name: "Remove lgtm sticker" }))
    await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledWith("/api/community/memes/meme_2", { method: "DELETE" }))
    expect(onSelectMeme).not.toHaveBeenCalled()

    fireEvent.click(view.getByTestId(tid.memeTile("meme_1")))
    expect(onSelectMeme).toHaveBeenCalledWith(expect.objectContaining({ id: "meme_1", attachmentId: "att_gif_1" }))
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("prevents iOS zoom on search/tag inputs, keeps search focused on clear, and isolates file drop from composer", async () => {
    const queryClient = createQueryClient()
    const parentDrop = vi.fn()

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

    fireEvent.click(screen.getByRole("button", { name: "Edit tag for cooking" }))
    const tagInput = screen.getByRole("textbox", { name: "Sticker tag" })
    expect(tagInput.className).toContain("text-base")
    expect(tagInput.className).toContain("sm:text-xs")

    const file = new File(["gif"], "party.gif", { type: "image/gif" })
    fireEvent.drop(view.getByTestId(tid.memesPopover), {
      dataTransfer: { types: ["Files"], files: [file] },
    })
    expect(parentDrop).not.toHaveBeenCalled()
  })

  it("keeps GIF thumbnail static on hover when prefers-reduced-motion is enabled", async () => {
    mocks.reducedMotion = true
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
          previewObjectUrl: "https://cdn.alook.test/cooking.gif",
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
