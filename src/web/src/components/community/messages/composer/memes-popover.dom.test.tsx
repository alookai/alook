import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { createElement } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BUILTIN_MEMES, type CommunityMemeResource } from "@alook/shared"
import { toast } from "sonner"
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
  mocks.apiFetch.mockReset().mockImplementation(async (path: string, opts?: { method?: string }) => {
    const method = opts?.method ?? "GET"
    if (path === "/api/community/memes" && method === "GET") return { memes: sampleMemes }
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

  it("renders pure Memes grid with static GIF first frame, hover animation, hover delete (no tag/search UI), and instant click send", async () => {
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
    expect(view.queryByRole("searchbox")).toBeNull()
    expect(view.queryByText("Alook")).toBeNull()
    expect(view.queryByText("My Memes")).toBeNull()

    const orderedIds = Array.from(view.getByTestId(tid.memesGrid).querySelectorAll<HTMLElement>('[data-testid^="community-meme-tile-"]'))
      .map((el) => el.dataset.testid)
    expect(orderedIds).toEqual([
      tid.memeTile("meme_1"),
      tid.memeTile("meme_2"),
      ...BUILTIN_MEMES.map((m) => tid.memeTile(m.slug)),
    ])

    const gifTile = view.getByTestId(tid.memeTile("meme_1"))
    const gifImg = gifTile.querySelector("img")!
    expect(gifImg.getAttribute("src")).toBe("https://cdn.alook.test/cooking-thumb.webp")
    expect(gifTile.parentElement?.querySelector('[data-slot="meme-gif-badge"]')).not.toBeNull()

    fireEvent.pointerEnter(gifTile.parentElement!)
    await waitFor(() => expect(gifImg.getAttribute("src")).toBe("https://cdn.alook.test/cooking.gif"))
    fireEvent.pointerLeave(gifTile.parentElement!)
    await waitFor(() => expect(gifImg.getAttribute("src")).toBe("https://cdn.alook.test/cooking-thumb.webp"))

    const removeButtons = screen.getAllByRole("button", { name: "Remove sticker" })
    expect(removeButtons).toHaveLength(2)
    fireEvent.click(removeButtons[1]!)
    await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledWith("/api/community/memes/meme_2", { method: "DELETE" }))
    expect(onSelectMeme).not.toHaveBeenCalled()

    fireEvent.click(view.getByTestId(tid.memeTile("meme_1")))
    expect(onSelectMeme).toHaveBeenCalledWith(expect.objectContaining({ id: "meme_1", attachmentId: "att_gif_1" }))
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("opens an in-place Remove popup on mobile touch long-press without closing outer popover and isolates file drop", async () => {
    mocks.hoverCapable = false
    const queryClient = createQueryClient()
    const parentDrop = vi.fn()
    const onSelectMeme = vi.fn()
    const onClose = vi.fn()

    const view = render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          "div",
          { onDrop: parentDrop },
          createElement(MemesPopoverContent, { onSelectMeme, onClose }),
        ),
      ),
    )

    await waitFor(() => expect(view.getByTestId(tid.memesGrid)).toBeVisible())
    expect(screen.queryByRole("button", { name: "Remove sticker" })).toBeNull()

    const builtinTile = view.getByTestId(tid.memeTile("alook-cooking"))
    fireEvent.pointerDown(builtinTile, { pointerType: "touch" })
    await new Promise((r) => setTimeout(r, 500))
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull()
    fireEvent.pointerUp(builtinTile, { pointerType: "touch" })

    const tile = view.getByTestId(tid.memeTile("meme_1"))
    fireEvent.pointerDown(tile, { pointerType: "touch" })
    await waitFor(() => expect(screen.getByRole("button", { name: "Remove" })).toBeVisible(), { timeout: 1500 })
    // In-place popup is portaled outside the memes panel (no bottom toolbar inside the panel).
    expect(view.getByTestId(tid.memesPopover).querySelector('[data-slot="meme-touch-actions"]')).toBeNull()
    expect(document.querySelector('[data-slot="popover-content"] [data-slot="meme-touch-actions"]')).not.toBeNull()
    fireEvent.pointerUp(tile, { pointerType: "touch" })
    fireEvent.click(tile)
    expect(onSelectMeme).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole("button", { name: "Remove" }))
    await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledWith("/api/community/memes/meme_1", { method: "DELETE" }))
    expect(onClose).not.toHaveBeenCalled()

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

  it("renders all 6 built-in Alook stickers with zero personal memes, disallows deletion, and sends fetched GIF as sticker File", async () => {
    mocks.apiFetch.mockResolvedValue({ memes: [] })
    const gifBytes = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
    let resolveFetch!: (res: Response) => void
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve
        }),
    )
    vi.stubGlobal("fetch", fetchMock)

    const queryClient = createQueryClient()
    const onSelectMeme = vi.fn()
    const onClose = vi.fn()
    const view = render(
      createElement(QueryClientProvider, { client: queryClient },
        createElement(MemesPopoverContent, { onSelectMeme, onClose })),
    )

    await waitFor(() => expect(view.getByTestId(tid.memesGrid)).toBeVisible())
    expect(mocks.apiFetch).toHaveBeenCalledWith("/api/community/memes", expect.objectContaining({ method: "GET" }))
    const orderedIds = Array.from(view.getByTestId(tid.memesGrid).querySelectorAll<HTMLElement>('[data-testid^="community-meme-tile-"]'))
      .map((el) => el.dataset.testid)
    expect(orderedIds).toEqual(BUILTIN_MEMES.map((m) => tid.memeTile(m.slug)))
    expect(screen.queryByRole("button", { name: "Remove sticker" })).toBeNull()

    const cookingTile = view.getByTestId(tid.memeTile("alook-cooking"))
    fireEvent.click(cookingTile)
    fireEvent.click(cookingTile)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith("/api/community/memes/builtin/alook-cooking", expect.objectContaining({ signal: expect.any(AbortSignal) }))

    resolveFetch(new Response(gifBytes, { status: 200, headers: { "Content-Type": "image/gif" } }))
    await waitFor(() => expect(onSelectMeme).toHaveBeenCalledOnce())
    expect(onClose).toHaveBeenCalledOnce()

    const selected = onSelectMeme.mock.calls[0]![0] as { slug: string; width: number; height: number; contentType: string; file: File }
    expect(selected.slug).toBe("alook-cooking")
    expect(selected.width).toBe(320)
    expect(selected.height).toBe(320)
    expect(selected.contentType).toBe("image/gif")
    expect(selected.file).toBeInstanceOf(File)
    expect(selected.file.name).toBe("alook-cooking.gif")
    expect(selected.file.type).toBe("image/gif")
    expect(selected.file.size).toBe(gifBytes.byteLength)
  })

  it("shows error toast when fetching a built-in sticker fails and keeps built-in tiles interactive when personal memes fail to load", async () => {
    mocks.apiFetch.mockRejectedValue(new Error("Network error"))
    const errorSpy = vi.spyOn(toast, "error").mockImplementation(() => "")
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 502 })))

    const queryClient = createQueryClient()
    const onSelectMeme = vi.fn()
    const onClose = vi.fn()
    const view = render(
      createElement(QueryClientProvider, { client: queryClient },
        createElement(MemesPopoverContent, { onSelectMeme, onClose })),
    )

    await waitFor(() => expect(view.getByRole("button", { name: "Retry" })).toBeVisible())
    fireEvent.click(view.getByTestId(tid.memeTile("alook-lgtm")))
    await waitFor(() => expect(errorSpy).toHaveBeenCalledWith("Couldn’t send sticker"))
    expect(onSelectMeme).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it("uploads built-in sticker files through uploadFileAsync with displayMode='sticker'", async () => {
    const owner = await createCommunityQueryOwner()
    const runtime = owner.registry.runtime
    const scope = { kind: "channel" as const, id: "cha_1", serverId: "srv_1" }
    const file = new File([new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])], "alook-cooking.gif", { type: "image/gif" })
    const uploadFileAsync = vi.fn(async () => ({
      id: "att_uploaded_builtin",
      filename: file.name,
      contentType: file.type,
      size: file.size,
      width: 320,
      height: 320,
      displayMode: "sticker" as const,
    }))

    let nonce: string | undefined
    act(() => {
      nonce = acceptMessageIntent(runtime, scope, {
        content: "",
        author: { id: "u_1", name: "Alli", avatar: "A" },
        attachments: [{
          file,
          previewObjectUrl: "/api/community/memes/builtin/alook-cooking",
          width: 320,
          height: 320,
          displayMode: "sticker",
        }],
      })
    })
    const prepared = await prepareMessageIntent({
      runtime,
      scope,
      nonce: nonce!,
      assertOwner: () => {},
      uploadFileAsync,
      target: { channelId: "cha_1" },
    })

    expect(uploadFileAsync).toHaveBeenCalledWith(expect.objectContaining({
      file,
      width: 320,
      height: 320,
      displayMode: "sticker",
    }))
    expect(prepared.ok).toBe(true)
    if (prepared.ok) {
      expect(prepared.attachments).toEqual([
        expect.objectContaining({ id: "att_uploaded_builtin", displayMode: "sticker", width: 320, height: 320 }),
      ])
    }
  })
})
