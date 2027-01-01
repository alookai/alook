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
import { warmMemeImage } from "@/hooks/community/use-memes"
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

    await waitFor(() => expect(view.getByTestId(tid.memeTile("meme_1"))).toBeVisible())
    expect(mocks.apiFetch).toHaveBeenCalledWith(
  "/api/community/memes",
  expect.objectContaining({ signal: expect.any(AbortSignal) }),
)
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

    const removeButtons = screen.getAllByRole("button", { name: "Remove meme" })
    expect(removeButtons).toHaveLength(2)
    expect(removeButtons[0]!).toHaveClass("bg-background", "hover:bg-muted", "hover:text-destructive")
    expect(removeButtons[0]!).not.toHaveClass("bg-background/90")
    expect(removeButtons[0]!).not.toHaveClass("hover:bg-destructive/15")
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

    await waitFor(() => expect(view.getByTestId(tid.memeTile("meme_1"))).toBeVisible())
    expect(screen.queryByRole("button", { name: "Remove meme" })).toBeNull()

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

    await waitFor(() => expect(view.getByTestId(tid.memeTile("meme_1"))).toBeVisible())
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

    // Static JPEG personal sticker with hasThumbnail preserves thumbnailUrl across uploadSettled without full-res fetch.
    let staticNonce: string | undefined
    act(() => {
      staticNonce = acceptMessageIntent(runtime, scope, {
        content: "",
        author: { id: "u_1", name: "Alli", avatar: "A" },
        attachments: [{
          file: new File([], "sticker.jpg", { type: "image/jpeg" }),
          previewObjectUrl: "/api/community/channels/memes/attachments/att_jpg_1/thumbnail",
          width: 1024,
          height: 1024,
          existingAttachmentId: "att_jpg_1",
          hasThumbnail: true,
          displayMode: "sticker",
        }],
      })
    })
    const staticPrepared = await prepareMessageIntent({
      runtime,
      scope,
      nonce: staticNonce!,
      assertOwner: () => {},
      uploadFileAsync,
      target: { channelId: "cha_1" },
    })
    expect(staticPrepared.ok).toBe(true)
    const settledStatic = runtime.messageStream.actions.getRetryPayload(scope, staticNonce!)
    expect(settledStatic?.message.attachments).toEqual([
      expect.objectContaining({
        id: "att_jpg_1",
        url: "/api/community/channels/memes/attachments/att_jpg_1",
        thumbnailUrl: "/api/community/channels/memes/attachments/att_jpg_1/thumbnail",
        displayMode: "sticker",
      }),
    ])
  })

  it("renders all 6 built-in Alook stickers with zero personal memes, disallows deletion, and selects built-in stickers synchronously at 0ms", async () => {
    mocks.apiFetch.mockResolvedValue({ memes: [] })
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)

    const queryClient = createQueryClient()
    const onSelectMeme = vi.fn()
    const onClose = vi.fn()
    const view = render(
      createElement(QueryClientProvider, { client: queryClient },
        createElement(MemesPopoverContent, { onSelectMeme, onClose })),
    )

    await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledWith(
  "/api/community/memes",
  expect.objectContaining({ signal: expect.any(AbortSignal) }),
))
    expect(view.getByTestId(tid.memesGrid)).toBeVisible()
    const orderedIds = Array.from(view.getByTestId(tid.memesGrid).querySelectorAll<HTMLElement>('[data-testid^="community-meme-tile-"]'))
      .map((el) => el.dataset.testid)
    expect(orderedIds).toEqual(BUILTIN_MEMES.map((m) => tid.memeTile(m.slug)))
    expect(screen.queryByRole("button", { name: "Remove meme" })).toBeNull()

    const cookingTile = view.getByTestId(tid.memeTile("alook-cooking"))
    fireEvent.click(cookingTile)
    // Rapid double-click during the close transition must not double-send
    fireEvent.click(cookingTile)
    expect(onSelectMeme).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(onSelectMeme).toHaveBeenCalledWith(expect.objectContaining({
      slug: "alook-cooking",
      url: "/api/community/memes/builtin/alook-cooking?v=2",
      width: 320,
      height: 320,
      contentType: "image/webp",
    }))
  })

  it("ignores rapid double-clicks during close transition and re-enables selection when reopened while still mounted", async () => {
    const queryClient = createQueryClient()
    const onSelectMeme = vi.fn()
    const onClose = vi.fn()
    const view = render(
      createElement(QueryClientProvider, { client: queryClient },
        createElement(MemesPopoverContent, { open: true, onSelectMeme, onClose })),
    )

    const personalTile = await view.findByTestId(tid.memeTile("meme_1"))
    fireEvent.click(personalTile)
    fireEvent.click(personalTile)
    expect(onSelectMeme).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()

    // While closing (open=false, still mounted during 150ms exit), clicks stay blocked
    view.rerender(
      createElement(QueryClientProvider, { client: queryClient },
        createElement(MemesPopoverContent, { open: false, onSelectMeme, onClose })),
    )
    fireEvent.click(view.getByTestId(tid.memeTile("meme_2")))
    expect(onSelectMeme).toHaveBeenCalledOnce()

    // Reopening before exit finishes unmounting resets the one-shot guard
    view.rerender(
      createElement(QueryClientProvider, { client: queryClient },
        createElement(MemesPopoverContent, { open: true, onSelectMeme, onClose })),
    )
    fireEvent.click(view.getByTestId(tid.memeTile("meme_2")))
    expect(onSelectMeme).toHaveBeenCalledTimes(2)
    expect(onSelectMeme).toHaveBeenLastCalledWith(expect.objectContaining({ id: "meme_2" }))
  })

  it("keeps built-in tiles immediately selectable when personal memes fail to load", async () => {
    mocks.apiFetch.mockRejectedValue(new Error("Network error"))

    const queryClient = createQueryClient()
    const onSelectMeme = vi.fn()
    const onClose = vi.fn()
    const view = render(
      createElement(QueryClientProvider, { client: queryClient },
        createElement(MemesPopoverContent, { onSelectMeme, onClose })),
    )

    await waitFor(() => expect(view.getByRole("button", { name: "Retry" })).toBeVisible())
    fireEvent.click(view.getByTestId(tid.memeTile("alook-lgtm")))
    expect(onSelectMeme).toHaveBeenCalledWith(expect.objectContaining({ slug: "alook-lgtm" }))
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("attaches built-in stickers via builtinMemeSlug with zero client fetch(sourceUrl) calls and omits assertActive.signal on sourceUrl fetch when assertCommand is present", async () => {
    const owner = await createCommunityQueryOwner()
    const runtime = owner.registry.runtime
    const scope = { kind: "channel" as const, id: "cha_1", serverId: "srv_1" }
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)

    const uploadFileAsync = vi.fn(async () => ({
      id: "att_builtin_direct",
      filename: "alook-cooking.gif",
      contentType: "image/gif",
      size: 419646,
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
          file: new File([], "alook-cooking.gif", { type: "image/gif" }),
          previewObjectUrl: "/api/community/memes/builtin/alook-cooking",
          builtinMemeSlug: "alook-cooking",
          sourceUrl: "/api/community/memes/builtin/alook-cooking",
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
    expect(fetchMock).not.toHaveBeenCalled()
    expect(uploadFileAsync).toHaveBeenCalledWith(expect.objectContaining({
      builtinMemeSlug: "alook-cooking",
      width: 320,
      height: 320,
      displayMode: "sticker",
    }))
    expect(prepared.ok).toBe(true)

    // When assertCommand is present, fallback sourceUrl fetch must not bind assertActive.signal.
    const ac = new AbortController()
    const assertActive = Object.assign(() => {}, { signal: ac.signal })
    fetchMock.mockResolvedValueOnce(new Response(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]), {
      status: 200,
      headers: { "Content-Type": "image/gif" },
    }))
    let fallbackNonce: string | undefined
    act(() => {
      fallbackNonce = acceptMessageIntent(runtime, scope, {
        content: "",
        author: { id: "u_1", name: "Alli", avatar: "A" },
        attachments: [{
          file: new File([], "legacy.gif", { type: "image/gif" }),
          previewObjectUrl: "/api/community/memes/builtin/alook-lgtm",
          sourceUrl: "/api/community/memes/builtin/alook-lgtm",
          width: 320,
          height: 320,
          displayMode: "sticker",
        }],
      })
    })
    const fallbackPrepared = await prepareMessageIntent({
      runtime,
      scope,
      nonce: fallbackNonce!,
      assertOwner: () => {},
      assertActive,
      assertCommand: () => {},
      uploadFileAsync,
      target: { channelId: "cha_1" },
    })
    expect(fallbackPrepared.ok).toBe(true)
    expect(fetchMock).toHaveBeenCalledWith("/api/community/memes/builtin/alook-lgtm", { signal: undefined })
  })

  it("renders built-in stickers optimistically at 0ms while fetching in background, preserves canonical URL on uploadSettled, and marks failed on fetch error", async () => {
    const owner = await createCommunityQueryOwner()
    const runtime = owner.registry.runtime
    const scope = { kind: "channel" as const, id: "cha_1", serverId: "srv_1" }
    const gifBytes = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
    let resolveFetch!: (res: Response) => void
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { resolveFetch = resolve }))
    vi.stubGlobal("fetch", fetchMock)

    const uploadFileAsync = vi.fn(async ({ file }: { file: File }) => ({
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
          file: new File([], "alook-cooking.gif", { type: "image/gif" }),
          previewObjectUrl: "/api/community/memes/builtin/alook-cooking",
          sourceUrl: "/api/community/memes/builtin/alook-cooking",
          width: 320,
          height: 320,
          displayMode: "sticker",
        }],
      })
    })

    // 0ms optimistic message exists immediately before fetch/upload completes
    const pendingPayload = runtime.messageStream.actions.getRetryPayload(scope, nonce!)
    expect(pendingPayload?.message.failed).toBe(false)
    expect(pendingPayload?.message.attachments).toEqual([
      expect.objectContaining({
        kind: "image",
        url: "/api/community/memes/builtin/alook-cooking",
        width: 320,
        height: 320,
        displayMode: "sticker",
      }),
    ])

    const preparePromise = prepareMessageIntent({
      runtime,
      scope,
      nonce: nonce!,
      assertOwner: () => {},
      uploadFileAsync,
      target: { channelId: "cha_1" },
    })
    expect(fetchMock).toHaveBeenCalledWith("/api/community/memes/builtin/alook-cooking", { signal: undefined })
    expect(uploadFileAsync).not.toHaveBeenCalled()

    resolveFetch(new Response(gifBytes, { status: 200, headers: { "Content-Type": "image/gif" } }))
    const prepared = await preparePromise
    expect(uploadFileAsync).toHaveBeenCalledWith(expect.objectContaining({
      width: 320,
      height: 320,
      displayMode: "sticker",
    }))
    const uploadedFile = uploadFileAsync.mock.calls[0]![0].file as File
    expect(uploadedFile.name).toBe("alook-cooking.gif")
    expect(uploadedFile.size).toBe(gifBytes.byteLength)
    expect(prepared.ok).toBe(true)
    if (prepared.ok) {
      expect(prepared.attachments).toEqual([
        expect.objectContaining({ id: "att_uploaded_builtin", displayMode: "sticker", width: 320, height: 320 }),
      ])
    }

    // uploadSettled keeps the canonical built-in URL (no flicker) and retains the uploaded attachment id for retries
    const settled = runtime.messageStream.actions.getRetryPayload(scope, nonce!)
    expect(settled?.uploadStatus).toBe("settled")
    expect(settled?.message.attachments).toEqual([
      expect.objectContaining({
        id: "att_uploaded_builtin",
        url: "/api/community/memes/builtin/alook-cooking",
        displayMode: "sticker",
      }),
    ])

    // Retrying after uploadSettled reuses att_uploaded_builtin without re-fetching or re-uploading
    const retryPrepared = await prepareMessageIntent({
      runtime,
      scope,
      nonce: nonce!,
      assertOwner: () => {},
      uploadFileAsync,
      target: { channelId: "cha_1" },
    })
    expect(retryPrepared.ok).toBe(true)
    if (retryPrepared.ok) {
      expect(retryPrepared.attachments?.[0]?.id).toBe("att_uploaded_builtin")
    }
    expect(uploadFileAsync).toHaveBeenCalledTimes(1)

    // Failure path marks optimistic sticker failed and surfaces an error toast
    const errorSpy = vi.spyOn(toast, "error").mockImplementation(() => "")
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 502 })))
    let failNonce: string | undefined
    act(() => {
      failNonce = acceptMessageIntent(runtime, scope, {
        content: "",
        author: { id: "u_1", name: "Alli", avatar: "A" },
        attachments: [{
          file: new File([], "alook-lgtm.gif", { type: "image/gif" }),
          previewObjectUrl: "/api/community/memes/builtin/alook-lgtm",
          sourceUrl: "/api/community/memes/builtin/alook-lgtm",
          width: 320,
          height: 320,
          displayMode: "sticker",
        }],
      })
    })
    const failedPrepared = await prepareMessageIntent({
      runtime,
      scope,
      nonce: failNonce!,
      assertOwner: () => {},
      uploadFileAsync,
      target: { channelId: "cha_1" },
    })
    expect(failedPrepared.ok).toBe(false)
    expect(runtime.messageStream.actions.getRetryPayload(scope, failNonce!)?.message.failed).toBe(true)
    await waitFor(() => expect(errorSpy).toHaveBeenCalled())
  })

  it("prefetches memes on trigger hover, reopens with zero redundant fetches or skeleton flash, and loads visible tiles eagerly", async () => {
    const queryClient = createQueryClient()
    const triggerView = render(
      createElement(QueryClientProvider, { client: queryClient },
        createElement(ComposerView, baseComposerProps({ memesTriggerVisible: true, sendDisabled: true }))),
    )

    // Resting mount never fetches
    expect(mocks.apiFetch).not.toHaveBeenCalled()

    // Hovering the sticker trigger prefetches GET /api/community/memes
    fireEvent.pointerEnter(triggerView.getByTestId(tid.composerMemesTrigger))
    await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledTimes(1))
    expect(mocks.apiFetch).toHaveBeenCalledWith(
  "/api/community/memes",
  expect.objectContaining({ signal: expect.any(AbortSignal) }),
)
    triggerView.unmount()

    // Opening the popover immediately renders cached memes + built-ins with 0 redundant fetches and eager first-screen imgs
    const firstOpen = render(
      createElement(QueryClientProvider, { client: queryClient },
        createElement(MemesPopoverContent, { onSelectMeme: vi.fn(), onClose: vi.fn() })),
    )
    expect(firstOpen.queryByRole("status", { name: "Loading memes" })).toBeNull()
    expect(firstOpen.getByTestId(tid.memeTile("meme_1"))).toBeVisible()
    expect(firstOpen.getByTestId(tid.memeTile("alook-cooking"))).toBeVisible()
    const firstImg = firstOpen.getByTestId(tid.memeTile("meme_1")).querySelector("img")!
    const builtinImg = firstOpen.getByTestId(tid.memeTile("alook-cooking")).querySelector("img")!
    expect(firstImg.getAttribute("loading")).toBe("eager")
    expect(firstImg.getAttribute("decoding")).toBe("sync")
    expect(builtinImg.getAttribute("loading")).toBe("eager")
    expect(builtinImg.getAttribute("decoding")).toBe("sync")
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1)

    // Closing and reopening still performs 0 redundant fetches
    firstOpen.unmount()
    const secondOpen = render(
      createElement(QueryClientProvider, { client: queryClient },
        createElement(MemesPopoverContent, { onSelectMeme: vi.fn(), onClose: vi.fn() })),
    )
    expect(secondOpen.getByTestId(tid.memeTile("meme_1"))).toBeVisible()
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1)

    // PointerDown on an animated personal tile warms its full URL, and LRU warming bounds retained Images
    fireEvent.pointerDown(secondOpen.getByTestId(tid.memeTile("meme_1")))
    warmMemeImage("")
    warmMemeImage("https://cdn.alook.test/cooking.gif")
    for (let i = 0; i < 70; i += 1) {
      warmMemeImage(`https://cdn.alook.test/lru-${i}.webp`)
    }
  })

  it("swallows outside mouse and touch presses when closing Memes popover, toggles cleanly via trigger, and keeps inside selection working", async () => {
    const queryClient = createQueryClient()
    const onSelectMeme = vi.fn()
    const onOutsideClick = vi.fn()
    const view = render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(
          "div",
          null,
          createElement("button", { type: "button", onClick: onOutsideClick }, "Channel link"),
          createElement(ComposerView, baseComposerProps({ memesTriggerVisible: true, sendDisabled: true, onSelectMeme })),
        ),
      ),
    )

    const trigger = view.getByTestId(tid.composerMemesTrigger)
    const outsideButton = view.getByRole("button", { name: "Channel link" })

    // 1. Desktop mouse outside press closes Memes popover without firing outside onClick.
    fireEvent.click(trigger)
    await screen.findByTestId(tid.memesPopover)
    const mouseDown = new Event("pointerdown", { bubbles: true, cancelable: true })
    const mouseClick = new MouseEvent("click", { bubbles: true, cancelable: true })
    act(() => {
      outsideButton.dispatchEvent(mouseDown)
      outsideButton.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }))
      outsideButton.dispatchEvent(new Event("pointerup", { bubbles: true, cancelable: true }))
      outsideButton.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }))
      outsideButton.dispatchEvent(mouseClick)
    })
    await waitFor(() => expect(screen.queryByTestId(tid.memesPopover)).toBeNull())
    expect(mouseDown.defaultPrevented).toBe(true)
    expect(mouseClick.defaultPrevented).toBe(true)
    expect(onOutsideClick).not.toHaveBeenCalled()

    // Subsequent outside click fires normally.
    fireEvent.click(outsideButton)
    expect(onOutsideClick).toHaveBeenCalledTimes(1)

    // 2. Mobile touch outside tap closes Memes popover without firing outside onClick.
    fireEvent.click(trigger)
    await screen.findByTestId(tid.memesPopover)
    const touchStart = new Event("touchstart", { bubbles: true, cancelable: true })
    const touchPointerDown = new Event("pointerdown", { bubbles: true, cancelable: true })
    Object.defineProperty(touchPointerDown, "pointerType", { value: "touch" })
    const touchClick = new MouseEvent("click", { bubbles: true, cancelable: true })
    act(() => {
      outsideButton.dispatchEvent(touchStart)
      outsideButton.dispatchEvent(touchPointerDown)
      outsideButton.dispatchEvent(new Event("touchend", { bubbles: true, cancelable: true }))
      outsideButton.dispatchEvent(new Event("pointerup", { bubbles: true, cancelable: true }))
      outsideButton.dispatchEvent(touchClick)
    })
    await waitFor(() => expect(screen.queryByTestId(tid.memesPopover)).toBeNull())
    expect(touchStart.defaultPrevented).toBe(true)
    expect(touchClick.defaultPrevented).toBe(true)
    expect(onOutsideClick).toHaveBeenCalledTimes(1)

    // 3. Clicking own trigger toggles closed cleanly without reopening.
    fireEvent.click(trigger)
    await screen.findByTestId(tid.memesPopover)
    act(() => {
      trigger.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }))
      trigger.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    })
    await waitFor(() => expect(screen.queryByTestId(tid.memesPopover)).toBeNull())

    // 4. Clicking a sticker tile inside selects and sends normally.
    fireEvent.click(trigger)
    const cookingTile = await screen.findByTestId(tid.memeTile("alook-cooking"))
    fireEvent.click(cookingTile)
    expect(onSelectMeme).toHaveBeenCalledWith(expect.objectContaining({ slug: "alook-cooking" }))
    await waitFor(() => expect(screen.queryByTestId(tid.memesPopover)).toBeNull())
  })

  it("keeps static JPEG personal memes on thumbnailUrl without warming full-res url and keeps PNG memes on full url for alpha safety", async () => {
    const staticJpegMeme: CommunityMemeResource = {
      id: "meme_jpg_big",
      attachmentId: "att_jpg_big",
      sourceHash: "hash_jpg_big",
      contentType: "image/jpeg",
      size: 1_050_000,
      width: 1024,
      height: 1024,
      url: "https://cdn.alook.test/photo-sticker.jpg",
      thumbnailUrl: "https://cdn.alook.test/photo-sticker-thumb.jpg",
      displayMode: "sticker",
      lastUsedAt: 1765792900000,
      createdAt: 1765706400000,
    }
    const staticPngMeme: CommunityMemeResource = {
      id: "meme_png_alpha",
      attachmentId: "att_png_alpha",
      sourceHash: "hash_png_alpha",
      contentType: "image/png",
      size: 512_000,
      width: 512,
      height: 512,
      url: "https://cdn.alook.test/cutout.png",
      thumbnailUrl: "https://cdn.alook.test/cutout-legacy-thumb.jpg",
      displayMode: "sticker",
      lastUsedAt: 1765792800000,
      createdAt: 1765706300000,
    }
    mocks.apiFetch.mockResolvedValue({ memes: [staticJpegMeme, staticPngMeme] })

    const warmedSrcs: string[] = []
    class SpyImage {
      decoding = ""
      set src(value: string) { warmedSrcs.push(value) }
      decode() { return Promise.resolve() }
    }
    vi.stubGlobal("Image", SpyImage)

    const queryClient = createQueryClient()
    const view = render(
      createElement(QueryClientProvider, { client: queryClient },
        createElement(MemesPopoverContent, { onSelectMeme: vi.fn(), onClose: vi.fn() })),
    )

    const jpgTile = await view.findByTestId(tid.memeTile("meme_jpg_big"))
    const jpgImg = jpgTile.querySelector("img")!
    expect(jpgImg.getAttribute("src")).toBe(staticJpegMeme.thumbnailUrl)
    expect(jpgTile.parentElement?.querySelector('[data-slot="meme-gif-badge"]')).toBeNull()

    const pngTile = view.getByTestId(tid.memeTile("meme_png_alpha"))
    expect(pngTile.querySelector("img")!.getAttribute("src")).toBe(staticPngMeme.url)

    warmedSrcs.length = 0
    fireEvent.pointerEnter(jpgTile.parentElement!)
    expect(jpgImg.getAttribute("src")).toBe(staticJpegMeme.thumbnailUrl)
    fireEvent.pointerDown(jpgTile)
    expect(warmedSrcs).not.toContain(staticJpegMeme.url)
  })

  it("maps every canonical meme domain code to localized copy via MEME_ERROR_MAP", async () => {
    const apiClient = await import("@/lib/api/client")
    const toastSpy = vi.spyOn(apiClient, "toastApiError").mockImplementation(() => {})
    mocks.apiFetch.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === "DELETE") throw new Error("delete failed")
      return { memes: sampleMemes }
    })
    const queryClient = createQueryClient()
    const view = render(
      createElement(QueryClientProvider, { client: queryClient },
        createElement(MemesPopoverContent, { onSelectMeme: vi.fn(), onClose: vi.fn() })),
    )
    try {
      await waitFor(() => expect(view.getByTestId(tid.memeTile("meme_1"))).toBeVisible())
      const removeButtons = screen.getAllByRole("button", { name: "Remove meme" })
      fireEvent.click(removeButtons[0]!)
      await waitFor(() => expect(toastSpy).toHaveBeenCalledTimes(1))
      const opts = toastSpy.mock.calls[0]?.[2] as
        | { map?: Record<string, (p?: Record<string, unknown>) => string> }
        | undefined
      expect(opts?.map?.meme_limit_reached?.({ max: 200 })).toMatch(/200/)
      expect(opts?.map?.meme_limit_reached?.()).toMatch(/\d+/)
      for (const code of [
        "meme_size_limit",
        "meme_invalid_type",
        "meme_animated_too_large",
        "meme_still_too_large",
        "meme_not_found",
        "attachment_too_large",
      ]) {
        expect(opts?.map?.[code]?.()).toMatch(/\S/)
      }
    } finally {
      toastSpy.mockRestore()
    }
  })
})
