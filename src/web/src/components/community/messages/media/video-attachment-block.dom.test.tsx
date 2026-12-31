import React from "react"
import "fake-indexeddb/auto"
import { Blob as NativeBlob } from "node:buffer"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, waitFor } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { VideoAttachmentBlock } from "./video-attachment-block"
import { AttachmentCard } from "./attachment-card"
import { Message } from "../message"
import { preloadMessageRichBlocks } from "../message-rich-blocks-lazy"
import { requestNativeBack } from "@/components/ui/native-back-layer"
import type { FileAttachment } from "@/lib/community/models/message"
import { createIdbPersister, clearAllPersistedCaches } from "@/lib/query-persister"
import { captureVideoPreviewOwner, readVideoPreview, saveVideoPreview } from "@/lib/community/media/video-preview-cache"
import * as previewCache from "@/lib/community/media/video-preview-cache"
import { resetVideoProbeQueueForTests } from "@/lib/community/media/video-telemetry"
import * as analyticsFoundation from "@/lib/analytics-foundation"
import * as clientErrors from "@/lib/client-errors"
import { keys } from "idb-keyval"
import { cacheStore } from "@/lib/query-cache-store"
import { SESSION_ACCOUNT_HEADER } from "@/lib/session-account"
import { resetTransferCapabilitiesForTest, setTransferCapabilitiesOverrideForTest } from "@/lib/transfer"

const attachment: FileAttachment = { kind: "file", name: "clip.mp4", url: "/attachments/clip", contentType: "video/mp4", size: "1 KB", sizeBytes: 1024 }
let play = vi.fn<() => Promise<void>>()
let pause = vi.fn<() => void>()
const mounted: Array<ReturnType<typeof render>> = []
const popoverDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "popover")
const audioTracksDescriptor = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "audioTracks")
const styles: HTMLStyleElement[] = []

beforeAll(async () => {
  await preloadMessageRichBlocks()
})

beforeEach(() => {
  play = vi.fn(function(this: HTMLMediaElement) {
    Object.defineProperty(this, "paused", { configurable: true, value: false })
    this.dispatchEvent(new Event("play"))
    return Promise.resolve()
  })
  pause = vi.fn(function(this: HTMLMediaElement) {
    Object.defineProperty(this, "paused", { configurable: true, value: true })
    this.dispatchEvent(new Event("pause"))
  })
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(play)
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(pause)
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined)
})

afterEach(() => {
  for (const screen of mounted.splice(0)) screen.unmount()
  resetTransferCapabilitiesForTest()
  resetVideoProbeQueueForTests()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  for (const style of styles.splice(0)) style.parentNode?.removeChild(style)
  if (popoverDescriptor) Object.defineProperty(HTMLElement.prototype, "popover", popoverDescriptor)
  if (audioTracksDescriptor) Object.defineProperty(HTMLMediaElement.prototype, "audioTracks", audioTracksDescriptor)
})

function setup() {
  const screen = render(<VideoAttachmentBlock attachment={attachment} />)
  mounted.push(screen)
  const video = screen.container.querySelector("video")!
  return { screen, video }
}

async function setupMessage() {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} })
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} unobserve() {} })
  const onReply = vi.fn()
  const screen = render(<Message m={{ id: "video-message", type: "chat", authorId: "author", authorName: "Alice",
    content: "Video controls in a message", createdAt: new Date(0).toISOString(), grouped: false, attachments: [attachment] }}
    hoverCapable={false} onReply={onReply} onCopy={vi.fn()} onOpenThread={vi.fn()} />)
  mounted.push(screen)
  await waitFor(() => expect(screen.container.querySelector("video")).not.toBeNull())
  return { screen, video: screen.container.querySelector("video")!, onReply }
}

async function touchTap(target: HTMLElement) {
  await act(async () => {
    const pointer = { pointerType: "touch", pointerId: 17, button: 0, clientX: 80, clientY: 100 }
    fireEvent.pointerDown(target, pointer)
    fireEvent.touchStart(target)
    fireEvent.pointerUp(target, pointer)
    fireEvent.touchEnd(target)
    fireEvent.click(target, { button: 0, clientX: 80, clientY: 100 })
  })
}

function metadata(video: HTMLVideoElement, duration = 10) {
  Object.defineProperties(video, {
    duration: { configurable: true, value: duration },
    readyState: { configurable: true, value: 4 },
    videoWidth: { configurable: true, value: 640 },
    videoHeight: { configurable: true, value: 480 },
  })
  fireEvent.loadedMetadata(video)
}

function fallbackMenus() {
  vi.stubGlobal("CSS", { ...CSS, supports: () => false })
  Reflect.deleteProperty(HTMLElement.prototype, "popover")
  Reflect.deleteProperty(HTMLMediaElement.prototype, "audioTracks")
  const style = document.createElement("style")
  style.textContent = ".media-popup[data-open] { display: block !important }"
  document.head.appendChild(style)
  styles.push(style)
}

function previewPlatform() {
  vi.stubGlobal("Blob", NativeBlob)
  const revoke = vi.fn()
  const create = vi.fn(() => "blob:restored-video-preview")
  const OriginalURL = URL
  vi.stubGlobal("URL", class extends OriginalURL {
    static createObjectURL = create
    static revokeObjectURL = revoke
  })
  return { create, revoke }
}

async function previewOwner(source: string) {
  await clearAllPersistedCaches()
  const persister = createIdbPersister("viewer")
  await persister.rememberAccountIdentity({ id: "viewer", email: "viewer@example.test" }, () => {})
  const owner = await captureVideoPreviewOwner("viewer", source)
  if (!owner) throw new Error("Preview fixture has no qualified current account")
  return { owner, persister }
}

const cachedAttachment: FileAttachment = { ...attachment, id: "preview-clip", url: "/api/community/channels/preview-channel/attachments/preview-clip" }

describe("video attachment", () => {
  it("keeps the expanded bar and before-start skin usable through idle, error and retry", async () => {
    const style = document.createElement("style")
    style.textContent = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "video-attachment.css"), "utf8")
    document.head.appendChild(style); styles.push(style)
    const { screen, video } = setup()
    metadata(video); fireEvent.seeked(video)
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Play video clip.mp4" })))
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Expand video" })))
    const toolbar = screen.getByRole("toolbar", { name: "Video controls" })
    const player = video.closest<HTMLElement>(".alook-video-player")!
    fireEvent.pointerLeave(player)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 2200)) })
    expect(player).toHaveAttribute("data-controls-visible")
    expect(toolbar).toHaveAttribute("data-visible")
    expect(getComputedStyle(player).getPropertyValue("--media-controls-before-start").trim()).toBe("visible")
    fireEvent.error(video)
    expect(screen.getByRole("toolbar")).toBe(toolbar)
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Retry clip.mp4" })))
    const replacement = document.querySelector<HTMLVideoElement>('video')!
    expect(replacement).not.toBe(video)
    expect(document.querySelectorAll("video")).toHaveLength(1)
    expect(screen.getByRole("toolbar")).toBe(toolbar)
    expect(toolbar).not.toHaveAttribute("data-started")
    expect(toolbar).toHaveAttribute("data-visible")
    expect(toolbar.closest("[inert]")).toBeNull()
    expect(getComputedStyle(toolbar).visibility).toBe("visible")
    expect(getComputedStyle(toolbar).opacity).toBe("1")
    expect(getComputedStyle(toolbar).pointerEvents).toBe("auto")
    expect(screen.getByRole("button", { name: "More actions" })).toBeEnabled()
    expect(screen.getByRole("button", { name: "Shrink video" })).toBeEnabled()
    metadata(replacement); fireEvent.seeked(replacement)
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Shrink video" })))
    expect(screen.queryByRole("toolbar")).toBeNull()
    expect(screen.getByRole("button", { name: "Play video clip.mp4" })).toBeVisible()
    expect(getComputedStyle(player).getPropertyValue("--media-controls-before-start").trim()).toBe("")
  })

  it("captures from the original paused video, commits, and restores a Blob poster in a new UI owner", async () => {
    const platform = previewPlatform()
    const { owner, persister } = await previewOwner(cachedAttachment.url)
    const draw = vi.fn()
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: draw } as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(callback => {
      queueMicrotask(() => callback(new Blob([new Uint8Array([255, 216, 255, 224, 1, 2, 3])], { type: "image/jpeg" })))
    })
    const first = render(<VideoAttachmentBlock attachment={cachedAttachment} />); mounted.push(first)
    const video = first.container.querySelector("video")!
    await waitFor(() => expect(video.preload).toBe("metadata"))
    metadata(video); fireEvent.seeked(video)
    await waitFor(async () => expect((await readVideoPreview(owner, cachedAttachment.url))?.poster).toBeInstanceOf(Blob))
    expect(draw).toHaveBeenCalledExactlyOnceWith(video, 0, 0, 640, 480)
    expect(play).not.toHaveBeenCalled()
    // After legacy poster capture, detach <video src> to cut off Chrome's ~1 MiB continuation download
    await waitFor(() => expect(video.getAttribute("src")).toBeNull())
    expect(video.poster).toBe("blob:restored-video-preview")
    first.unmount()
    const second = render(<VideoAttachmentBlock attachment={cachedAttachment} />); mounted.push(second)
    const restored = second.container.querySelector("video")!
    await waitFor(() => expect(restored.poster).toBe("blob:restored-video-preview"))
    expect(restored.preload).toBe("none")
    expect(second.container.querySelector("article")?.style.aspectRatio).toBe("640/480")
    metadata(restored)
    expect(restored.currentTime).toBe(0)
    expect(draw).toHaveBeenCalledTimes(1)
    expect(platform.create).toHaveBeenCalledTimes(2)
    second.unmount()
    expect(platform.revoke).toHaveBeenCalledTimes(2)
    persister.stopPersisting()
  })

  it("restores detached legacy video src cleanly on Play without React re-mutating src mid-play", async () => {
    previewPlatform()
    const { owner, persister } = await previewOwner(cachedAttachment.url)
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(cb => {
      queueMicrotask(() => cb(new Blob([new Uint8Array([255, 216, 255, 224])], { type: "image/jpeg" })))
    })
    const view = render(<VideoAttachmentBlock attachment={cachedAttachment} />); mounted.push(view)
    const video = view.container.querySelector("video")!
    await waitFor(() => expect(video.preload).toBe("metadata"))
    metadata(video); fireEvent.seeked(video)
    await waitFor(async () => expect((await readVideoPreview(owner, cachedAttachment.url))?.poster).toBeInstanceOf(Blob))
    await waitFor(() => expect(video.getAttribute("src")).toBeNull())

    const setAttrSpy = vi.spyOn(video, "setAttribute")
    await act(async () => fireEvent.click(view.getByRole("button", { name: "Play video clip.mp4" })))
    expect(video.getAttribute("src")).toBe(cachedAttachment.url)
    expect(setAttrSpy.mock.calls.filter(([k]) => k === "src")).toHaveLength(1)
    expect(play).toHaveBeenCalledOnce()
    persister.stopPersisting()
  })

  it("restores detached src when opening expanded player from context menu after legacy capture", async () => {
    previewPlatform()
    const { owner, persister } = await previewOwner(cachedAttachment.url)
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D)
    const jpeg = new Blob([new Uint8Array([255, 216, 255, 224])], { type: "image/jpeg" })
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(cb => cb(jpeg))
    const view = render(<VideoAttachmentBlock attachment={cachedAttachment} />); mounted.push(view)
    const video = view.container.querySelector("video")!
    await waitFor(() => expect(video.preload).toBe("metadata"))
    metadata(video); fireEvent.seeked(video)
    await waitFor(async () => expect((await readVideoPreview(owner, cachedAttachment.url))?.poster).toBeInstanceOf(Blob))
    await waitFor(() => expect(video.getAttribute("src")).toBeNull())

    fireEvent.contextMenu(view.getByTestId("community-media-block-clip.mp4"), { button: 2 })
    await act(async () => fireEvent.click(await view.findByRole("menuitem", { name: "Open" })))
    expect(video.getAttribute("src")).toBe(cachedAttachment.url)
    persister.stopPersisting()
  })

  it("does not detach src when context-menu Open races in-flight legacy poster capture", async () => {
    previewPlatform()
    const { persister } = await previewOwner(cachedAttachment.url)
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D)
    let finishBlob: BlobCallback | undefined
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(cb => { finishBlob = cb })
    const view = render(<VideoAttachmentBlock attachment={cachedAttachment} />); mounted.push(view)
    const video = view.container.querySelector("video")!
    await waitFor(() => expect(video.preload).toBe("metadata"))
    metadata(video); fireEvent.seeked(video)
    await waitFor(() => expect(finishBlob).toBeDefined())

    fireEvent.contextMenu(view.getByTestId("community-media-block-clip.mp4"), { button: 2 })
    await act(async () => fireEvent.click(await view.findByRole("menuitem", { name: "Open" })))
    await act(async () => finishBlob!(new Blob([new Uint8Array([255, 216, 255, 224])], { type: "image/jpeg" })))
    expect(video.getAttribute("src")).toBe(cachedAttachment.url)
    persister.stopPersisting()
  })

  it("clears revoked captured poster URL on retry", async () => {
    previewPlatform()
    const { owner, persister } = await previewOwner(cachedAttachment.url)
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D)
    const jpeg = new Blob([new Uint8Array([255, 216, 255, 224])], { type: "image/jpeg" })
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(cb => cb(jpeg))
    const view = render(<VideoAttachmentBlock attachment={cachedAttachment} />); mounted.push(view)
    const video = view.container.querySelector("video")!
    await waitFor(() => expect(video.preload).toBe("metadata"))
    metadata(video); fireEvent.seeked(video)
    await waitFor(async () => expect((await readVideoPreview(owner, cachedAttachment.url))?.poster).toBeInstanceOf(Blob))
    await waitFor(() => expect(video.getAttribute("poster")).toMatch(/^blob:/))

    await act(async () => fireEvent.click(view.getByRole("button", { name: "Play video clip.mp4" })))
    fireEvent.error(view.container.querySelector("video")!)
    await act(async () => fireEvent.click(view.getByTestId("community-media-retry-clip.mp4")))
    expect(view.container.querySelector("video")!.getAttribute("poster")).toBeNull()
    persister.stopPersisting()
  })

  it("preserves playing video src across thumbnailUrl prop updates without detaching", async () => {
    const view = render(<VideoAttachmentBlock attachment={attachment} />); mounted.push(view)
    await act(async () => fireEvent.click(view.getByRole("button", { name: "Play video clip.mp4" })))
    const video = view.container.querySelector("video")!
    expect(video.getAttribute("src")).toBe(attachment.url)
    view.rerender(<VideoAttachmentBlock attachment={{ ...attachment, thumbnailUrl: "/api/thumb-late" }} />)
    expect(view.container.querySelector("video")!.getAttribute("src")).toBe(attachment.url)
  })

  it("does not capture a later playing frame or rewind an early user play for the cache", async () => {
    previewPlatform()
    const { owner, persister } = await previewOwner(cachedAttachment.url)
    const draw = vi.fn()
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: draw } as unknown as CanvasRenderingContext2D)
    const screen = render(<VideoAttachmentBlock attachment={cachedAttachment} />); mounted.push(screen)
    const video = screen.container.querySelector("video")!
    await waitFor(() => expect(video.preload).toBe("metadata"))
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Play video clip.mp4" })))
    video.currentTime = 3
    metadata(video); fireEvent.seeked(video)
    await waitFor(async () => expect(await readVideoPreview(owner, cachedAttachment.url)).toMatchObject({ width: 640, height: 480 }))
    expect((await readVideoPreview(owner, cachedAttachment.url))?.poster).toBeUndefined()
    expect(draw).not.toHaveBeenCalled()
    expect(video.currentTime).toBe(3)
    expect(play).toHaveBeenCalledTimes(1)
    persister.stopPersisting()
  })

  it("cannot repopulate cleared storage when an already captured JPEG completes late", async () => {
    previewPlatform()
    const { persister } = await previewOwner(cachedAttachment.url)
    const saving = vi.spyOn(previewCache, "saveVideoPreview")
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D)
    let finish: BlobCallback | undefined
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(callback => { finish = callback })
    const screen = render(<VideoAttachmentBlock attachment={cachedAttachment} />); mounted.push(screen)
    const video = screen.container.querySelector("video")!
    await waitFor(() => expect(video.preload).toBe("metadata"))
    metadata(video); fireEvent.seeked(video)
    await waitFor(() => expect(finish).toBeDefined())
    await waitFor(() => expect(saving).toHaveBeenCalledTimes(1))
    await clearAllPersistedCaches()
    await act(async () => finish!(new Blob([new Uint8Array([255, 216, 255, 224])], { type: "image/jpeg" })))
    await waitFor(() => expect(saving).toHaveBeenCalledTimes(2))
    expect(await saving.mock.results[1]!.value).toBe(false)
    expect((await keys(cacheStore)).filter(key => previewCache.isVideoPreviewCacheKey(key))).toHaveLength(0)
    expect(play).not.toHaveBeenCalled()
    persister.stopPersisting()
  })
  it("keeps touch menu actions local while ordinary message body taps still open its menu", async () => {
    fallbackMenus()
    const fetch = vi.fn().mockRejectedValue(new Error("offline"))
    vi.stubGlobal("fetch", fetch)
    const { screen, video } = await setupMessage()
    metadata(video)
    fireEvent.seeked(video)
    await touchTap(screen.getByRole("button", { name: "Play video clip.mp4" }))
    await touchTap(screen.getByRole("button", { name: "More actions" }))
    await touchTap(await screen.findByRole("menuitem", { name: /^Speed/ }))
    expect(document.querySelector("[data-message-touch-menu][data-open]")).toBeNull()
    const rate = await screen.findByRole("menuitemradio", { name: "1.5×" })
    await touchTap(rate)
    await waitFor(() => expect(video.playbackRate).toBe(1.5))
    expect(document.querySelector("[data-message-touch-menu][data-open]")).toBeNull()
    await touchTap(screen.getByRole("menuitem", { name: "Download" }))
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(attachment.url, {
      credentials: "same-origin",
      signal: expect.any(AbortSignal),
      headers: { [SESSION_ACCOUNT_HEADER]: "viewer" },
    }))
    expect(document.querySelector("[data-message-touch-menu][data-open]")).toBeNull()
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull())
    await touchTap(screen.getByText("Video controls in a message", { exact: true }))
    await waitFor(() => expect(document.querySelector("[data-message-touch-menu][data-open]")).not.toBeNull())
    expect(screen.getByRole("menuitem", { name: "Reply" })).toBeVisible()
    expect(play).toHaveBeenCalledTimes(1)
  })

  it("does not start message reply swiping from a video menu item", async () => {
    fallbackMenus()
    const { screen, video, onReply } = await setupMessage()
    metadata(video)
    await touchTap(screen.getByRole("button", { name: "Play video clip.mp4" }))
    await touchTap(screen.getByRole("button", { name: "More actions" }))
    const speed = await screen.findByRole("menuitem", { name: /^Speed/ })
    await act(async () => {
      fireEvent.pointerDown(speed, { pointerType: "touch", pointerId: 2, clientX: 80, clientY: 100 })
      fireEvent.pointerMove(speed, { pointerType: "touch", pointerId: 2, clientX: 148, clientY: 102 })
      fireEvent.pointerUp(speed, { pointerType: "touch", pointerId: 2, clientX: 148, clientY: 102 })
    })
    expect(onReply).not.toHaveBeenCalled()
  })

  it.each([[10, 0.1], [0.05, 0.025]])("shows a paused frame for duration %s without starting playback", (duration, time) => {
    const { screen, video } = setup()
    metadata(video, duration)
    expect(video.currentTime).toBe(time)
    fireEvent.seeked(video)
    expect(video.paused).toBe(true)
    expect(play).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: "Play video clip.mp4" })).toBeVisible()
    expect(screen.queryByRole("button", { name: "Expand video" })).toBeNull()
    expect(screen.queryByRole("status")).toBeNull()
    expect(screen.container.querySelector("img")).toBeNull()
  })

  it("does not overwrite an early user play or a later seek when metadata repeats", async () => {
    const { screen, video } = setup()
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Play video clip.mp4" })))
    video.currentTime = 3
    metadata(video)
    expect(video.currentTime).toBe(3)
    expect(play).toHaveBeenCalledTimes(1)
    expect(screen.getByRole("button", { name: "Expand video" })).toBeInTheDocument()
  })

  it("keeps the same player and settings across mask and inline placement", async () => {
    const { screen, video } = setup()
    metadata(video)
    fireEvent.seeked(video)
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Play video clip.mp4" })))
    video.currentTime = 4
    video.volume = 0.4
    video.playbackRate = 1.25
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Expand video" })))
    expect(document.querySelector('[role="dialog"] video')).toBe(video)
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Shrink video" })))
    expect(screen.container.querySelector("article video")).toBe(video)
    expect(video.currentTime).toBe(4)
    expect(video.volume).toBe(0.4)
    expect(video.playbackRate).toBe(1.25)
    expect(pause).not.toHaveBeenCalled()
  })

  it("preserves a new menu focus while the previous mask finishes leaving", async () => {
    fallbackMenus()
    const { screen, video } = setup()
    metadata(video)
    fireEvent.seeked(video)
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Play video clip.mp4" })))
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Expand video" })))
    const mask = screen.getByRole("dialog", { name: attachment.name })
    await waitFor(() => expect(mask).not.toHaveAttribute("data-starting-style"))
    let finishExit!: () => void
    const finished = new Promise<void>(resolve => { finishExit = resolve })
    Object.defineProperty(mask, "getAnimations", { configurable: true, value: () => [{ finished }] })
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Shrink video" })))
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "More actions" })))
    const download = await screen.findByRole("menuitem", { name: "Download" })
    await act(async () => download.focus())
    expect(download).toHaveFocus()
    await act(async () => finishExit())
    await waitFor(() => expect(mask).not.toBeInTheDocument())
    expect(download).toHaveFocus()
    expect(screen.getByRole("menu", { name: "More actions" })).toBeVisible()
    expect(screen.container.querySelector("article video")).toBe(video)
    expect(pause).not.toHaveBeenCalled()
  })

  it.each(["Escape", "native back"])("dismisses Speed, More and the mask in order with %s", async method => {
    fallbackMenus()
    const { screen, video } = setup()
    metadata(video)
    fireEvent.seeked(video)
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Play video clip.mp4" })))
    video.currentTime = 4
    video.playbackRate = 1.25
    video.volume = 0.4
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Expand video" })))
    const mask = screen.getByRole("dialog", { name: attachment.name })
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "More actions" })))
    await act(async () => fireEvent.click(await screen.findByRole("menuitem", { name: /^Speed/ })))
    const rate = await screen.findByRole("menuitemradio", { name: "1.25×" })
    await act(async () => rate.focus())
    const dismiss = async () => act(async () => {
      if (method === "native back") expect(requestNativeBack(document)).toBe("requested")
      else fireEvent.keyDown(document.activeElement!, { key: "Escape", code: "Escape" })
    })
    await dismiss()
    await waitFor(() => expect(screen.queryByRole("menu", { name: "Playback speed" })).toBeNull())
    expect(screen.getByRole("menu", { name: "More actions" })).toBeVisible()
    expect(mask).toHaveAttribute("data-open")
    await dismiss()
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull())
    expect(mask).toHaveAttribute("data-open")
    await dismiss()
    await waitFor(() => expect(mask).not.toBeInTheDocument())
    expect(screen.container.querySelector("article video")).toBe(video)
    expect(video.currentTime).toBe(4)
    expect(video.playbackRate).toBe(1.25)
    expect(video.volume).toBe(0.4)
    expect(pause).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: "Expand video" })).toHaveFocus()
  })

  it("offers a fresh preview after media error and retires the failed node", async () => {
    const { screen, video } = setup()
    fireEvent.error(video)
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't play this file")
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Retry clip.mp4" })))
    const replacement = screen.container.querySelector("video")!
    expect(replacement).not.toBe(video)
    expect(video.getAttribute("src")).toBeNull()
    expect(pause).toHaveBeenCalled()
    metadata(replacement)
    expect(replacement.currentTime).toBe(0.1)
    expect(play).not.toHaveBeenCalled()
  })

  it("allows a blocked user play to be retried without replacing the video", async () => {
    play.mockRejectedValueOnce(new DOMException("blocked", "NotAllowedError"))
    const { screen, video } = setup()
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Play video clip.mp4" })))
    expect(screen.getByRole("alert")).toHaveTextContent("Playback was blocked")
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Try playing clip.mp4" })))
    expect(play).toHaveBeenCalledTimes(2)
    expect(screen.container.querySelector("video")).toBe(video)
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("releases the source on unmount and ignores a late rejected play", async () => {
    let reject!: (reason: Error) => void
    play.mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail }))
    const { screen, video } = setup()
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Play video clip.mp4" })))
    screen.unmount()
    expect(video.getAttribute("src")).toBeNull()
    expect(pause).toHaveBeenCalled()
    await act(async () => reject(new Error("late")))
    expect(document.querySelector("video")).toBeNull()
  })

  it("retires a replaced attachment and starts its own paused preview", () => {
    const { screen, video } = setup()
    metadata(video)
    screen.rerender(<VideoAttachmentBlock attachment={{ ...attachment, url: "/attachments/second" }} />)
    const replacement = screen.container.querySelector("video")!
    expect(replacement).not.toBe(video)
    expect(video.getAttribute("src")).toBeNull()
    expect(replacement.getAttribute("src")).toBe("/attachments/second")
    metadata(replacement)
    expect(replacement.currentTime).toBe(0.1)
    expect(play).not.toHaveBeenCalled()
  })

  it("keeps a failed download visible after the fallback menu closes and allows retry", async () => {
    fallbackMenus()
    const fetch = vi.fn().mockRejectedValue(new Error("offline"))
    vi.stubGlobal("fetch", fetch)
    const { screen, video } = setup()
    metadata(video)
    fireEvent.seeked(video)
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Play video clip.mp4" })))
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "More actions" })))
    const download = await screen.findByRole("menuitem", { name: "Download" })
    await act(async () => fireEvent.click(download))
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t save — retry"))
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull())
    expect(fetch).toHaveBeenCalledWith(attachment.url, {
      credentials: "same-origin",
      signal: expect.any(AbortSignal),
      headers: { [SESSION_ACCOUNT_HEADER]: "viewer" },
    })
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "More actions" })))
    const retryDownload = await screen.findByRole("menuitem", { name: "Retry download" })
    await act(async () => fireEvent.click(retryDownload))
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    expect(play).toHaveBeenCalledTimes(1)
  })

  it("opens speed choices from More and returns to Download before selecting a rate", async () => {
    fallbackMenus()
    const { screen, video } = setup()
    metadata(video)
    fireEvent.seeked(video)
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Play video clip.mp4" })))
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "More actions" })))
    const download = await screen.findByRole("menuitem", { name: "Download" })
    const speed = screen.getByRole("menuitem", { name: /^Speed/ })
    expect(download.compareDocumentPosition(speed) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.queryByRole("menuitemradio")).toBeNull()
    await act(async () => fireEvent.click(speed))
    await waitFor(() => expect(screen.getAllByRole("menuitemradio")).toHaveLength(7))
    await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Back to More" })))
    expect(screen.getByRole("menuitem", { name: "Download" })).toBeVisible()
    await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: /^Speed/ })))
    await act(async () => fireEvent.click(screen.getByRole("menuitemradio", { name: "1.5×" })))
    await waitFor(() => expect(video.playbackRate).toBe(1.5))
    expect(screen.getByRole("menu", { name: "More actions" })).toBeVisible()
    expect(screen.getByRole("menuitem", { name: /^Speed/ })).toHaveTextContent("1.5×")
  })

  it("synchronously restores cached video dimensions on remount under the same registry", () => {
    const view = render(<VideoAttachmentBlock attachment={cachedAttachment} />)
    mounted.push(view)
    const video = view.container.querySelector("video")!
    metadata(video)
    expect(view.container.querySelector("article")?.style.aspectRatio).toBe("640/480")

    view.rerender(<div />)
    view.rerender(<VideoAttachmentBlock attachment={cachedAttachment} />)
    expect(view.container.querySelector("article")?.style.aspectRatio).toBe("640/480")
  })

  it("expands directly to fullscreen dialog even inside a wide DesktopChatPane without opening a side panel", async () => {
    const { DesktopChatPane } = await import("@/components/community/shell/desktop-tabs/desktop-chat-pane")
    const resizeCallbacks = new Map<Element, (width: number) => void>()
    vi.stubGlobal("ResizeObserver", class implements ResizeObserver {
      constructor(private readonly cb: ResizeObserverCallback) {}
      observe(target: Element) {
        resizeCallbacks.set(target, width => this.cb([{ target, contentRect: new DOMRect(0, 0, width, 600) } as ResizeObserverEntry], this))
      }
      unobserve(target: Element) { resizeCallbacks.delete(target) }
      disconnect() {}
    })
    const view = render(
      <DesktopChatPane active enablePane>
        <VideoAttachmentBlock attachment={attachment} />
      </DesktopChatPane>,
    )
    mounted.push(view)
    act(() => resizeCallbacks.get(view.container.firstElementChild!)?.(960))
    const inlineVideo = view.container.querySelector("video")!
    metadata(inlineVideo)
    fireEvent.seeked(inlineVideo)

    await act(async () => fireEvent.click(view.getByRole("button", { name: "Play video clip.mp4" })))
    await act(async () => fireEvent.click(view.getByRole("button", { name: "Expand video" })))
    expect(document.querySelector('[role="dialog"]')).not.toBeNull()
    expect(document.querySelector("[data-desktop-side-pane]")).toBeNull()
  })

  it("emits WAE video.poster_paint, video.play_ttff, video.seek, video.playback and reports playback errors", async () => {
    const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => undefined)
    const errSpy = vi.spyOn(clientErrors, "reportClientError").mockReturnValue(true)
    const { screen, video } = setup()
    metadata(video)
    fireEvent.seeked(video)
    expect(trackSpy).toHaveBeenCalledWith(expect.objectContaining({
      kind: "operation",
      name: "video.poster_paint",
      surface: "client_probe",
      target: "cold",
      outcome: "ok",
    }))

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Play video clip.mp4" })))
    fireEvent.playing(video)
    expect(trackSpy).toHaveBeenCalledWith(expect.objectContaining({
      kind: "operation",
      name: "video.play_ttff",
      surface: "inline_player",
      target: "cold",
      outcome: "ok",
    }))
    expect(trackSpy).toHaveBeenCalledWith(expect.objectContaining({
      kind: "operation",
      name: "video.playback",
      surface: "player",
      target: "inline",
      outcome: "ok",
    }))

    fireEvent.seeking(video)
    fireEvent.seeked(video)
    expect(trackSpy).toHaveBeenCalledWith(expect.objectContaining({
      kind: "operation",
      name: "video.seek",
      surface: "player",
      target: "scrub",
      outcome: "ok",
    }))

    Object.defineProperty(video, "error", { configurable: true, value: { code: 2 } })
    fireEvent.error(video)
    expect(trackSpy).toHaveBeenCalledWith(expect.objectContaining({
      kind: "operation",
      name: "video.playback",
      surface: "player",
      target: "inline",
      outcome: "error",
      errorCode: "media_err_network",
    }))
    expect(errSpy).toHaveBeenCalledWith(
      "Video playback failed (media_err_network)",
      expect.objectContaining({
        kind: "ui_load_failed",
        boundary: "video_player",
        code: "media_err_network",
      }),
    )
  })

  it("deduplicates video.playback error WAE when both play() rejects and <video onError> fire in one attempt", async () => {
    const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => undefined)
    const errSpy = vi.spyOn(clientErrors, "reportClientError").mockReturnValue(true)
    play.mockRejectedValueOnce(new Error("decode failed"))
    const { screen, video } = setup()
    Object.defineProperty(video, "error", { configurable: true, value: { code: 3 } })
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Play video clip.mp4" })))
    fireEvent.error(video)

    const playbackErrors = trackSpy.mock.calls.filter(
      ([e]) => e.kind === "operation" && e.name === "video.playback" && e.outcome === "error",
    )
    expect(playbackErrors).toHaveLength(1)
    expect(errSpy).toHaveBeenCalledTimes(1)
  })

  it("caps concurrent legacy metadata probes at 4, releases stalled probes on timeout, and lets Play bypass immediately", async () => {
    const files: FileAttachment[] = [1, 2, 3, 4, 5].map((n) => ({
      ...attachment,
      name: `clip-${n}.mp4`,
      url: `/attachments/clip-${n}`,
    }))
    const view = render(
      <>
        {files.map((file) => <VideoAttachmentBlock key={file.url} attachment={file} />)}
      </>,
    )
    mounted.push(view)
    const videos = [...view.container.querySelectorAll("video")]
    expect(videos).toHaveLength(5)
    await waitFor(() => {
      expect(videos[0]!.preload).toBe("metadata")
      expect(videos[1]!.preload).toBe("metadata")
      expect(videos[2]!.preload).toBe("metadata")
      expect(videos[3]!.preload).toBe("metadata")
    })
    expect(videos[4]!.preload).toBe("none")

    await act(async () => fireEvent.click(view.getByRole("button", { name: "Play video clip-5.mp4" })))
    expect(videos[4]!.preload).toBe("metadata")
    expect(play).toHaveBeenCalledTimes(1)
  })

  it("releases a stalled legacy probe slot after timeout so queued videos are not starved", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })
    try {
      const files: FileAttachment[] = [1, 2, 3, 4, 5].map((n) => ({
        ...attachment,
        name: `stall-${n}.mp4`,
        url: `/attachments/stall-${n}`,
      }))
      const view = render(
        <>
          {files.map((file) => <VideoAttachmentBlock key={file.url} attachment={file} />)}
        </>,
      )
      mounted.push(view)
      const videos = [...view.container.querySelectorAll("video")]
      await act(async () => { await Promise.resolve() })
      expect(videos.slice(0, 4).every(v => v.preload === "metadata")).toBe(true)
      expect(videos[4]!.preload).toBe("none")

      await act(async () => { vi.advanceTimersByTime(10_000) })
      expect(videos[4]!.preload).toBe("metadata")
    } finally {
      vi.useRealTimers()
    }
  })

  it("anchors client_probe poster_paint duration to probe grant time instead of offscreen mount time", async () => {
    let nowMs = 1_000
    vi.spyOn(analyticsFoundation, "analyticsNowMs").mockImplementation(() => nowMs)
    const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => undefined)
    let ioCallback: IntersectionObserverCallback | null = null
    vi.stubGlobal("IntersectionObserver", class {
      readonly root = null
      readonly rootMargin = "100px"
      readonly scrollMargin = "0px"
      readonly thresholds = [0]
      constructor(cb: IntersectionObserverCallback) { ioCallback = cb }
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() { return [] }
    })

    const { video } = setup()
    await act(async () => { await Promise.resolve() })
    expect(video.preload).toBe("none")
    // Card sat offscreen for 45 seconds before scrolling into view.
    nowMs = 46_000
    act(() => {
      ioCallback?.([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver)
    })
    expect(video.preload).toBe("metadata")
    nowMs = 46_320
    metadata(video)
    fireEvent.seeked(video)

    expect(trackSpy).toHaveBeenCalledWith(expect.objectContaining({
      kind: "operation",
      name: "video.poster_paint",
      surface: "client_probe",
      target: "cold",
      outcome: "ok",
      durationMs: 320,
    }))
  })

  it("gates legacy probe via IntersectionObserver until visible", async () => {
    let ioCallback: IntersectionObserverCallback | undefined
    const disconnect = vi.fn()
    class MockIO {
      constructor(cb: IntersectionObserverCallback) { ioCallback = cb }
      observe = vi.fn()
      disconnect = disconnect
      unobserve = vi.fn()
    }
    vi.stubGlobal("IntersectionObserver", MockIO)
    try {
      const view = render(<VideoAttachmentBlock attachment={attachment} />); mounted.push(view)
      const video = view.container.querySelector("video")!
      await act(async () => { await Promise.resolve() })
      expect(video.preload).toBe("none")
      act(() => {
        ioCallback?.([{ isIntersecting: false } as IntersectionObserverEntry], {} as IntersectionObserver)
      })
      expect(video.preload).toBe("none")
      act(() => {
        ioCallback?.([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver)
      })
      expect(video.preload).toBe("metadata")
      expect(disconnect).toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("mounts <video> from AttachmentCard on Play click with poster, ratio, and TTFF telemetry", async () => {
    const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => undefined)
    const posterVideo: FileAttachment = {
      kind: "file",
      name: "demo-poster.mp4",
      url: "/api/community/channels/c1/attachments/v-poster",
      contentType: "application/octet-stream",
      size: "2 KB",
      sizeBytes: 2048,
      thumbnailUrl: "/api/community/channels/c1/attachments/v-poster/thumbnail",
      width: 1280,
      height: 720,
    }
    const view = render(<AttachmentCard attachment={posterVideo} />)
    mounted.push(view)
    const posterCard = view.getByTestId("community-media-block-demo-poster.mp4")
    expect(posterCard).toHaveAttribute("data-video-poster-card")
    expect(posterCard.style.aspectRatio).toBe("1280/720")
    expect(posterCard.querySelectorAll("video")).toHaveLength(0)

    await act(async () => fireEvent.click(view.getByRole("button", { name: "Play video demo-poster.mp4" })))
    await waitFor(() => expect(view.container.querySelector("video")).not.toBeNull())
    const mountedVideo = view.container.querySelector("video")!
    expect(mountedVideo.getAttribute("poster")).toBe(posterVideo.thumbnailUrl)
    expect(view.getByTestId("community-media-block-demo-poster.mp4").style.aspectRatio).toBe("1280/720")
    expect(play).toHaveBeenCalledOnce()
    fireEvent.playing(mountedVideo)
    expect(trackSpy).toHaveBeenCalledWith(expect.objectContaining({
      kind: "operation",
      name: "video.play_ttff",
      surface: "poster_card",
      target: "cold",
      outcome: "ok",
    }))
  })

  it("opens expanded dialog paused without autoplaying on AttachmentCard poster context-menu Open", async () => {
    const posterVideo: FileAttachment = {
      kind: "file",
      name: "ctx-poster.mp4",
      url: "/api/community/channels/c1/attachments/v-ctx",
      contentType: "video/mp4",
      size: "2 KB",
      sizeBytes: 2048,
      thumbnailUrl: "/api/community/channels/c1/attachments/v-ctx/thumbnail",
      width: 1280,
      height: 720,
    }
    const view = render(<AttachmentCard attachment={posterVideo} />)
    mounted.push(view)
    fireEvent.contextMenu(view.getByTestId("community-media-block-ctx-poster.mp4"), { button: 2 })
    await act(async () => fireEvent.click(await view.findByRole("menuitem", { name: "Open" })))
    await waitFor(() => expect(document.querySelector("video")).not.toBeNull())
    expect(play).not.toHaveBeenCalled()
  })

  it("syncs idle rollover without detach and swaps 403 in-place without leaking signed URLs", async () => {
    const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => undefined)
    const errSpy = vi.spyOn(clientErrors, "reportClientError").mockReturnValue(true)
    const urlA = "/media/v1/c/c1/a/v-signed/file/eyJlIjoxMDAwfQ.sigA"
    const urlB = "/media/v1/c/c1/a/v-signed/file/eyJlIjoyMDAwfQ.sigB"
    const view = render(<VideoAttachmentBlock attachment={{ ...attachment, name: "signed-clip.mp4", url: urlA }} />)
    mounted.push(view)
    const sameVideo = view.container.querySelector("video")!
    const removeAttrSpy = vi.spyOn(sameVideo, "removeAttribute")
    view.rerender(<VideoAttachmentBlock attachment={{ ...attachment, name: "signed-clip.mp4", url: urlB }} />)
    expect(sameVideo.getAttribute("src")).toBe(urlB)
    expect(removeAttrSpy).not.toHaveBeenCalledWith("src")

    play.mockRejectedValueOnce(new DOMException("403", "NotSupportedError"))
    await act(async () => fireEvent.click(view.getByRole("button", { name: "Play video signed-clip.mp4" })))
    await waitFor(() => expect(sameVideo.getAttribute("src")).toBe("/api/community/channels/c1/attachments/v-signed"))
    expect(view.container.querySelector("video")).toBe(sameVideo)
    expect(play).toHaveBeenCalledTimes(2)
    expect(errSpy).not.toHaveBeenCalled()
    expect(trackSpy.mock.calls.filter(([e]) => e.outcome === "error")).toHaveLength(0)

    await act(async () => {
      fireEvent.error(sameVideo)
    })
    expect(view.getByRole("alert")).toHaveTextContent("Couldn't play this file")
    expect(JSON.stringify(trackSpy.mock.calls) + JSON.stringify(errSpy.mock.calls)).not.toContain("/media/v1/")
  })

  it("keeps active playback pinned across bucket rollover and thumbnailUrl updates", async () => {
    const urlA = "/media/v1/c/c1/a/v-signed/file/eyJlIjoxMDAwfQ.sigA"
    const urlB = "/media/v1/c/c1/a/v-signed/file/eyJlIjoyMDAwfQ.sigB"
    const thumbA = "/media/v1/c/c1/a/v-signed/thumb/eyJlIjoxMDAwfQ.sigA"
    const thumbB = "/media/v1/c/c1/a/v-signed/thumb/eyJlIjoyMDAwfQ.sigB"
    const baseCard = { ...attachment, name: "rollover.mp4", width: 1280, height: 720 }
    const cardView = render(<AttachmentCard attachment={{ ...baseCard, url: urlA, thumbnailUrl: thumbA }} />)
    mounted.push(cardView)
    await act(async () => fireEvent.click(cardView.getByRole("button", { name: "Play video rollover.mp4" })))
    await waitFor(() => expect(cardView.container.querySelector("video")).not.toBeNull())
    const playingVideo = cardView.container.querySelector("video")!
    cardView.rerender(<AttachmentCard attachment={{ ...baseCard, url: urlB, thumbnailUrl: thumbB }} />)
    expect(cardView.container.querySelector("video")).toBe(playingVideo)
    expect(playingVideo.getAttribute("src")).toBe(urlA)
  })

  it("ignores stale play rejection when onError already swapped to canonical fallback", async () => {
    const errSpy = vi.spyOn(clientErrors, "reportClientError").mockReturnValue(true)
    const urlA = "/media/v1/c/c1/a/v-signed/file/eyJlIjoxMDAwfQ.sigA"
    let rejectFirstPlay!: (reason?: unknown) => void
    play.mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectFirstPlay = reject }))
    const raceView = render(<VideoAttachmentBlock attachment={{ ...attachment, name: "race.mp4", url: urlA }} />)
    mounted.push(raceView)
    const raceVideo = raceView.container.querySelector("video")!
    await act(async () => fireEvent.click(raceView.getByRole("button", { name: "Play video race.mp4" })))
    await act(async () => {
      fireEvent.error(raceVideo)
    })
    expect(raceVideo.getAttribute("src")).toBe("/api/community/channels/c1/attachments/v-signed")
    errSpy.mockClear()
    await act(async () => {
      rejectFirstPlay(new DOMException("403", "NotSupportedError"))
      await Promise.resolve()
    })
    expect(raceView.container.querySelector('[role="alert"]')).toBeNull()
    expect(errSpy).not.toHaveBeenCalled()
  })

  it("pins expanded Open playback across bucket rollover", async () => {
    const urlA = "/media/v1/c/c1/a/v-open/file/eyJlIjoxMDAwfQ.sigA"
    const urlB = "/media/v1/c/c1/a/v-open/file/eyJlIjoyMDAwfQ.sigB"
    const openView = render(
      <VideoAttachmentBlock attachment={{ ...attachment, name: "open.mp4", url: urlA }} initialExpanded />,
    )
    mounted.push(openView)
    const openVideo = document.querySelector<HTMLVideoElement>('video[data-testid="community-media-player-open.mp4"]')!
    await act(async () => {
      fireEvent.play(openVideo)
    })
    openView.rerender(
      <VideoAttachmentBlock attachment={{ ...attachment, name: "open.mp4", url: urlB }} initialExpanded />,
    )
    expect(openVideo.getAttribute("src")).toBe(urlA)
  })

  it("restores canonical URL directly after idle probe 403 detach", async () => {
    const urlA = "/media/v1/c/c1/a/v-open/file/eyJlIjoxMDAwfQ.sigA"
    const canonical = "/api/community/channels/c1/attachments/v-open"
    const idleView = render(<VideoAttachmentBlock attachment={{ ...attachment, name: "idle.mp4", url: urlA }} />)
    mounted.push(idleView)
    const idleVideo = idleView.container.querySelector("video")!
    await act(async () => {
      fireEvent.error(idleVideo)
    })
    expect(idleVideo.getAttribute("src")).toBe(canonical)
    idleVideo.removeAttribute("src")
    await act(async () => {
      fireEvent.click(idleView.getByRole("button", { name: "Play video idle.mp4" }))
    })
    expect(idleVideo.getAttribute("src")).toBe(canonical)
  })

  it("shows concise Save video, Save file, and Share labels in VideoControls and context menu on mobile", async () => {
    fallbackMenus()
    setTransferCapabilitiesOverrideForTest({
      copyText: true,
      copyImage: true,
      saveImageToPhotos: true,
      saveVideoToPhotos: true,
      saveToFiles: true,
      shareText: true,
      shareFile: true,
      maxFileBytes: 100 * 1024 * 1024,
      maxCopyImageBytes: 10 * 1024 * 1024,
      nativeMobileTransfer: true,
    })
    const { screen, video } = setup()
    metadata(video)
    fireEvent.seeked(video)
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Play video clip.mp4" })))
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "More actions" })))
    expect(await screen.findByRole("menuitem", { name: "Save video" })).toBeVisible()
    expect(screen.getByRole("menuitem", { name: "Save file" })).toBeVisible()
    expect(screen.getByRole("menuitem", { name: "Share" })).toBeVisible()
    await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Save video" })))
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "More actions" })))
    await act(async () => fireEvent.click(await screen.findByRole("menuitem", { name: "Share" })))

    let resolvePending!: (res: Response) => void
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { resolvePending = resolve })))
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "More actions" })))
    await act(async () => fireEvent.click(await screen.findByRole("menuitem", { name: "Save file" })))
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "More actions" })))
    const cancelItem = await screen.findByRole("menuitem", { name: "Cancel" })
    await act(async () => fireEvent.click(cancelItem))
    resolvePending(new Response("ok"))

    fireEvent.contextMenu(screen.getByTestId("community-media-block-clip.mp4"), { button: 2 })
    expect(await screen.findByRole("menuitem", { name: "Save video" })).toBeVisible()
    expect(screen.getByRole("menuitem", { name: "Save file" })).toBeVisible()
    expect(screen.getByRole("menuitem", { name: "Share" })).toBeVisible()
  })
})
