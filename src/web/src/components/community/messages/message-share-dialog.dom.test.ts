import { ShareImageSessionError } from "@/lib/community/media/share-image-session"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Blob as NodeBlob } from "node:buffer"
import React from "react"
import { act, waitFor } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { domToBlob } from "modern-screenshot"
import { toast } from "sonner"
import {
  MessageShareDialog,
  shareCardRenderErrorMessage,
  writeShareCardToClipboard,
} from "./message-share-dialog"
import type { RenderMsg } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import { formatMessageTime } from "@/lib/community/format-time"
import { resetTransferCapabilitiesForTest } from "@/lib/transfer"

const profileState = vi.hoisted(() => ({ map: new Map<string, Record<string, unknown>>() }))
const componentMocks = vi.hoisted(() => ({
  avatarProps: vi.fn(),
  bodyProps: vi.fn(),
  dialogProps: vi.fn(),
}))
const sessionMocks = vi.hoisted(() => ({
  prepare: vi.fn(),
  capture: vi.fn(),
}))

vi.mock("@/lib/community-db/projections", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/community-db/projections")>(),
  useCanonicalProfilesByUserId: () => profileState.map,
}))
vi.mock("@/lib/community/media/share-image-session", async () => {
  const { ShareImageSessionBudgetError, ShareImageSessionError } = await import(
    "@/lib/community/media/share-image-errors"
  )
  return {
    ShareImageSessionError,
    ShareImageSessionBudgetError,
    prepareShareImageSession: sessionMocks.prepare,
    capturePreparedShareImage: sessionMocks.capture,
  }
})
vi.mock("modern-screenshot", () => ({ domToBlob: vi.fn() }))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock("@/components/brand/animated-alook-logo", () => ({
  AnimatedAlookLogo: (props: React.ComponentProps<"svg">) => React.createElement(
    "svg",
    { ...props, "data-inline-alook-logo": "", viewBox: "0 0 16 16" },
    React.createElement("path", { d: "M0 0h16v16H0z" }),
  ),
}))
vi.mock("../community-avatar", () => ({
  Avatar: (props: Record<string, unknown>) => {
    componentMocks.avatarProps(props)
    return props.src
      ? React.createElement("img", { src: props.src, "data-avatar-photo-state": "ready" })
      : React.createElement("span", { "data-avatar-kind": "beam" })
  },
}))
vi.mock("./markdown/message-body", () => ({
  MessageBody: (props: { text: string }) => {
    componentMocks.bodyProps(props)
    return React.createElement("div", { "data-mock-message-body": "" }, props.text)
  },
}))
vi.mock("@/components/ui/button", () => ({
  Button: ({ variant, size: _size, ...props }: React.ComponentProps<"button"> & {
    variant?: string
    size?: string
  }) => React.createElement("button", { ...props, "data-variant": variant ?? "default" }),
}))
vi.mock("@/components/ui/dialog", () => {
  const Passthrough = ({ children }: { children?: React.ReactNode }) => children
  return {
    Dialog: ({ children, ...props }: { children?: React.ReactNode }) => {
      componentMocks.dialogProps(props)
      return children
    },
    DialogContent: ({ children, className }: { children?: React.ReactNode; className?: string }) =>
      React.createElement("div", { "data-mock-dialog-content": "", className }, children),
    DialogHeader: Passthrough,
    DialogTitle: Passthrough,
  }
})

function message(overrides: Partial<RenderMsg> = {}): RenderMsg {
  return {
    id: "m1",
    type: "chat",
    authorId: "u1",
    authorName: "Alice",
    content: "Current message",
    grouped: false,
    ...overrides,
  }
}

function preparedFrom(source: HTMLElement, assets = new Map<string, string | null>()) {
  const card = source.cloneNode(true) as HTMLElement
  card.removeAttribute("data-share-card-source")
  card.setAttribute("data-share-card", "")
  card.dataset.shareSessionState = "ready"
  return Object.freeze({
    markup: card.outerHTML,
    assets,
    width: 672,
    height: 240,
    backgroundColor: "rgb(255, 255, 255)",
    fontEmbedCSS: "@font-face{font-family:brand;src:url(data:font/woff2;base64,AA==)}",
  })
}

function renderMessage(m: RenderMsg | RenderMsg[] = message()) {
  const values = Array.isArray(m) ? m : [m]
  profileState.map = new Map()
  for (const value of values) {
    if (!value.authorId) continue
    profileState.map.set(value.authorId, {
      id: value.authorId,
      name: value.authorName,
      ...(value.authorAvatar ? { avatar: value.authorAvatar } : {}),
      avatarVersion: value.authorAvatarVersion ?? 0,
    })
  }
  return render(React.createElement(MessageShareDialog, { m, open: true, onClose: vi.fn() }))
}

async function renderReady(m: RenderMsg | RenderMsg[] = message()) {
  const renderer = renderMessage(m)
  await waitFor(() => {
    expect(renderer.container.querySelector('[data-share-session-state="ready"]')).not.toBeNull()
  })
  return renderer
}

function buttonWithText(container: HTMLElement, text: string): HTMLButtonElement {
  const button = [...container.querySelectorAll("button")]
    .find((candidate) => candidate.textContent?.includes(text))
  if (!button) throw new Error(`Missing ${text} button`)
  return button
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

class ClipboardItemStub {
  constructor(readonly items: Record<string, Blob>) {}
}

function installWebClipboard(write = vi.fn().mockResolvedValue(undefined)) {
  vi.stubGlobal("ClipboardItem", ClipboardItemStub)
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { write },
  })
  return write
}

function installMobileNative(
  invoke: (...args: any[]) => unknown,
  capabilities?: Record<string, unknown>,
) {
  const routed = vi.fn((command: string, ...rest: unknown[]) => {
    if (command === "mobile_transfer_capabilities") {
      if (capabilities) return Promise.resolve(capabilities)
      return Promise.reject(new Error("Command mobile_transfer_capabilities not found"))
    }
    return invoke(command, ...rest)
  })
  Object.defineProperty(window, "__TAURI__", {
    configurable: true,
    value: { core: { invoke: routed } },
  })
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("iPhone")
  return routed
}

beforeEach(() => {
  vi.stubGlobal("Blob", NodeBlob)
  vi.clearAllMocks()
  sessionMocks.prepare.mockImplementation(async (source: HTMLElement) => preparedFrom(source))
  sessionMocks.capture.mockImplementation(async (
    source: HTMLElement,
    fontEmbedCSS: string,
    rasterize: typeof domToBlob,
    options: { signal?: AbortSignal },
  ) => {
    if (options.signal?.aborted) throw new DOMException("aborted", "AbortError")
    const blob = await rasterize(source, { font: { cssText: fontEmbedCSS } })
    if (!blob) throw new ShareImageSessionError("rasterize")
    return blob
  })
  vi.mocked(domToBlob).mockResolvedValue(new Blob(["png"], { type: "image/png" }))
})

afterEach(() => {
  resetTransferCapabilitiesForTest()
  Reflect.deleteProperty(window, "__TAURI__")
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("MessageShareDialog session lifecycle", () => {
  it("keeps export actions disabled until the immutable preview is ready", async () => {
    installWebClipboard()
    const preparation = deferred<ReturnType<typeof preparedFrom>>()
    sessionMocks.prepare.mockReturnValueOnce(preparation.promise)
    const renderer = renderMessage()

    await waitFor(() => expect(sessionMocks.prepare).toHaveBeenCalledTimes(1))
    expect(renderer.container.querySelector("[data-share-card-source]")).not.toBeNull()
    expect(renderer.container.querySelector("[data-share-card]")).toBeNull()
    expect(buttonWithText(renderer.container, "Download").disabled).toBe(true)
    expect(buttonWithText(renderer.container, "Copy").disabled).toBe(true)

    await act(async () => preparation.resolve(preparedFrom(
      sessionMocks.prepare.mock.calls[0]![0] as HTMLElement,
    )))

    await waitFor(() => expect(renderer.container.querySelector("[data-share-card-source]")).toBeNull())
    expect(renderer.container.querySelector("[data-share-card]")).not.toBeNull()
    expect(buttonWithText(renderer.container, "Download").disabled).toBe(false)
    expect(buttonWithText(renderer.container, "Copy").disabled).toBe(false)
  })

  it("hides Copy and Share on browsers lacking ClipboardItem and Web Share", async () => {
    vi.stubGlobal("ClipboardItem", undefined)
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined })
    Object.defineProperty(navigator, "share", { configurable: true, value: undefined })
    const renderer = await renderReady()

    expect(buttonWithText(renderer.container, "Download")).toBeTruthy()
    expect(renderer.container.querySelector(`[data-testid="${tid.messageShareCopy}"]`)).toBeNull()
    expect(renderer.container.querySelector(`[data-testid="${tid.messageShareOut}"]`)).toBeNull()
  })

  it("renders message context and an inline brand SVG in the prepared preview", async () => {
    const createdAt = "2026-08-13T03:17:00.000Z"
    const renderer = await renderReady(message({
      createdAt,
      authorAvatar: "https://avatars.githubusercontent.com/u/1?v=4",
      content: "@Bob\n**visible** body",
      replyTo: { id: "original", authorName: "Bob", text: "Original body" },
      attachments: [
        { kind: "image", name: "photo.png", url: "/photo.png", width: 800, height: 400 },
        { kind: "file", name: "notes.txt", url: "/notes.txt", size: "1 KB" },
      ],
      reactions: [{ emoji: "👍", count: 2, me: true, userIds: ["u1"] }],
    }))
    const preview = renderer.container.querySelector('[data-share-session-state="ready"]')!

    expect(preview.querySelector("[data-share-timestamp]")?.textContent).toBe(formatMessageTime(createdAt))
    expect(preview.querySelector('[data-testid="message-share-reply-m1"]')?.textContent)
      .toContain("Original body")
    expect(preview.querySelector("[data-mock-message-body]")?.textContent).toBe("@Bob\n**visible** body")
    expect(preview.querySelector('[data-testid="message-share-image-m1-0"]')).not.toBeNull()
    expect(preview.querySelector('[data-testid="message-share-files-m1"]')?.textContent).toContain("notes.txt")
    expect(preview.querySelector("iframe")).toBeNull()
    expect(preview.querySelector("video")).toBeNull()
    expect(preview.querySelector("[data-share-identity-id=u1]")).not.toBeNull()
    expect(preview.querySelector("svg[data-inline-alook-logo]")).not.toBeNull()
    expect(preview.querySelector('img[src="/alook.svg"]')).toBeNull()
    expect(preview.querySelector("[data-share-brand]")?.getAttribute("data-share-brand-font"))
      .toBe("caveat")
  })

  it("keeps the ready preview frozen across profile-store rerenders", async () => {
    const shared = message({ authorAvatar: "/api/community/users/u1/avatar?v=1" })
    const renderer = await renderReady(shared)
    const card = renderer.container.querySelector("[data-share-card]")!
    const markup = card.outerHTML
    profileState.map = new Map([["u1", {
      id: "u1",
      name: "Changed live profile",
      avatar: "/api/community/users/u1/avatar?v=2",
      avatarVersion: 2,
    }]])

    renderer.rerender(React.createElement(MessageShareDialog, {
      m: shared,
      open: true,
      onClose: vi.fn(),
    }))
    await act(async () => Promise.resolve())

    expect(sessionMocks.prepare).toHaveBeenCalledTimes(1)
    expect(renderer.container.querySelector("[data-share-card]")?.outerHTML).toBe(markup)
  })

  it("shows a typed preparation error and retries from the source tree", async () => {
    installWebClipboard()
    sessionMocks.prepare
      .mockRejectedValueOnce(new ShareImageSessionError("assets", true))
      .mockImplementationOnce(async (source: HTMLElement) => preparedFrom(source))
    const renderer = renderMessage()

    await waitFor(() => expect(renderer.container.textContent).toContain("preparing images took too long"))
    expect(buttonWithText(renderer.container, "Copy").disabled).toBe(true)

    await act(async () => buttonWithText(renderer.container, "Retry").click())
    await waitFor(() => expect(renderer.container.querySelector("[data-share-card]")).not.toBeNull())
    expect(sessionMocks.prepare).toHaveBeenCalledTimes(2)
  })

  it("applies highlights only to the immutable preview and invalidates its PNG", async () => {
    const renderer = await renderReady(message({ content: "highlight this text" }))
    const body = renderer.container.querySelector<HTMLElement>("[data-share-body-id=m1]")!
    const text = body.querySelector("[data-mock-message-body]")!.firstChild!
    const selection = window.getSelection()!
    const range = document.createRange()
    range.setStart(text, 0)
    range.setEnd(text, 9)
    selection.removeAllRanges()
    selection.addRange(range)

    await act(async () => body.dispatchEvent(new MouseEvent("mouseup", { bubbles: true })))

    expect(body.querySelector("mark[data-hl]")?.textContent).toBe("highlight")
    expect(buttonWithText(renderer.container, "Reset highlight")).not.toBeNull()
  })
})

describe("MessageShareDialog message projection", () => {
  it("renders the live message timestamp beside the author", async () => {
    const createdAt = "2026-08-13T03:17:00.000Z"
    const renderer = await renderReady(message({ createdAt }))
    const timestamp = renderer.container.querySelector("[data-share-timestamp]")!

    expect(timestamp.textContent).toBe(formatMessageTime(createdAt))
    expect(timestamp.classList).toContain("text-xs")
    expect(timestamp.classList).toContain("text-muted-foreground")
    expect(timestamp.parentElement?.classList).toContain("items-baseline")
    expect(timestamp.parentElement?.classList).toContain("gap-2")
    expect(timestamp).toHaveAttribute("datetime", createdAt)
    expect(timestamp.parentElement?.querySelector("button")).toBeNull()
    expect(timestamp.previousElementSibling).toHaveAttribute("title", "Alice")
  })

  it("normalizes the first message to show author and timestamp while keeping grouped follow-ups collapsed", async () => {
    const single = await renderReady(message({
      grouped: true,
      createdAt: "2026-08-13T03:18:00.000Z",
    }))
    expect(single.container.querySelectorAll("[data-share-timestamp]")).toHaveLength(1)
    expect(single.container.querySelector("[data-share-identity-id=u1]")).not.toBeNull()
    single.unmount()

    const multi = await renderReady([
      message({ id: "m1", grouped: true, createdAt: "2026-08-13T03:18:00.000Z" }),
      message({ id: "m2", grouped: true, createdAt: "2026-08-13T03:19:00.000Z" }),
    ])
    expect(multi.container.querySelectorAll("[data-share-timestamp]")).toHaveLength(1)
    expect(multi.container.querySelectorAll("[data-share-identity-id]")).toHaveLength(1)
  })

  it("passes the custom avatar URL as an image source, not as fallback copy", async () => {
    await renderReady(message({ authorAvatar: "/api/community/users/u1/avatar" }))

    expect(componentMocks.avatarProps).toHaveBeenCalledWith(expect.objectContaining({
      label: "Alice",
      src: "/api/community/users/u1/avatar",
      seed: "u1",
    }))
  })

  it("renders the reply author and plain-text excerpt above the shared message", async () => {
    const renderer = await renderReady(message({
      replyTo: {
        id: "original",
        authorName: "Bob",
        text: "A formatted reply",
      },
    }))

    const reply = renderer.container.querySelector('[data-testid="message-share-reply-m1"]')!
    expect([...reply.querySelectorAll("span")].map((span) => span.textContent)).toEqual([
      "@Bob",
      "A formatted reply",
    ])
  })

  it("keeps the reply header while sharing the full visible body", async () => {
    const renderer = await renderReady(message({
      content: "@Bob Smith\n**visible** body",
      replyTo: {
        id: "original",
        authorName: "Bob Smith",
        text: "Original body",
      },
    }))

    expect(componentMocks.bodyProps).toHaveBeenCalledWith(expect.objectContaining({
      text: "@Bob Smith\n**visible** body",
    }))
    const reply = renderer.container.querySelector('[data-testid="message-share-reply-m1"]')!
    expect([...reply.querySelectorAll("span")].map((span) => span.textContent)).toEqual([
      "@Bob Smith",
      "Original body",
    ])
  })

  it("retains a visible mention-only body beside an attachment", async () => {
    const renderer = await renderReady(message({
      content: "@Bob\n",
      replyTo: { id: "original", authorName: "Bob", text: "Original body" },
      attachments: [{ kind: "image", name: "photo.png", url: "/photo.png" }],
    }))

    expect(renderer.container.querySelectorAll("[data-mock-message-body]")).toHaveLength(1)
    const singleAttachmentImg = renderer.container.querySelector<HTMLImageElement>(
      `[data-testid="${tid.messageShareImage("m1", 0)}"]`,
    )
    expect(singleAttachmentImg).not.toBeNull()
    expect(singleAttachmentImg).toHaveAttribute("decoding", "sync")
    expect(singleAttachmentImg).toHaveAttribute("loading", "eager")
  })

  it("sets sync decoding and eager loading on share-card attachment grid images", async () => {
    const renderer = await renderReady(message({
      content: "gallery",
      attachments: [
        { kind: "image", name: "one.png", url: "/one.png", width: 320, height: 240 },
        { kind: "image", name: "two.png", url: "/two.png", width: 320, height: 240 },
      ],
    }))

    for (const index of [0, 1]) {
      const img = renderer.container.querySelector<HTMLImageElement>(
        `[data-testid="${tid.messageShareImage("m1", index)}"]`,
      )
      expect(img).not.toBeNull()
      expect(img).toHaveAttribute("decoding", "sync")
      expect(img).toHaveAttribute("loading", "eager")
    }
  })

  it("renders the deleted-original state without stale reply details", async () => {
    const renderer = await renderReady(message({
      replyTo: {
        id: "original",
        authorName: "Bob",
        text: "Stale content",
        deleted: true,
      },
    }))

    const reply = renderer.container.querySelector('[data-testid="message-share-reply-m1"]')!
    expect(reply.querySelectorAll("span")).toHaveLength(1)
    expect([...reply.querySelectorAll("span")].map((span) => span.textContent)).toEqual([
      "Original message was deleted",
    ])
  })

  it("renders a clean fallback when replyTo is still loading instead of an empty @ prefix", async () => {
    const renderer = await renderReady(message({
      replyTo: {
        id: "original",
        authorName: "",
        text: "",
        loading: true,
      },
    }))

    const reply = renderer.container.querySelector('[data-testid="message-share-reply-m1"]')!
    expect(reply.textContent).toBe("Replying to an earlier message")
    expect(reply.textContent).not.toContain("@")
  })

  it("renders every emoji reaction with its count", async () => {
    const renderer = await renderReady(message({
      reactions: [
        { emoji: "👍", count: 2, me: true, userIds: ["u1", "u2"] },
        { emoji: "🎉", count: 11, me: false, userIds: [] },
      ],
    }))

    const reactions = renderer.container.querySelector('[data-testid="message-share-reactions-m1"]')!
    expect([...reactions.querySelectorAll("span")].map((span) => span.textContent)).toEqual(
      expect.arrayContaining(["👍", "2", "🎉", "11"]),
    )
  })

  it("renders single attached original at intrinsic ratio and static summary cards for non-image attachments, pages, and embeds", async () => {
    const renderer = await renderReady(message({
      attachments: [
        {
          kind: "image",
          name: "photo.png",
          url: "/original-photo.png",
          thumbnailUrl: "/thumbnail-photo.jpg",
          width: 1200,
          height: 800,
        },
        { kind: "file", name: "notes.txt", url: "/notes.txt", size: "1 KB" },
        { kind: "file", name: "demo.mp4", url: "/demo.mp4", contentType: "video/mp4", size: "4 MB" },
        { kind: "file", name: "clip.mp3", url: "/clip.mp3", contentType: "audio/mpeg", size: "2 MB" },
      ],
      pages: [
        { kind: "alook_page", id: "p1", type: "page", title: "Release Dashboard" },
      ],
      embeds: [
        { title: "Design Spec", provider: "Alook Docs", desc: "Fixed-width card contract", color: "#ff9915" },
      ],
    }))

    const container = renderer.container.querySelector('[data-testid="message-share-images-m1"]')!
    expect(container).toHaveAttribute("data-share-image-layout", "single")
    const image = renderer.container.querySelector<HTMLImageElement>(
      `[data-testid="${tid.messageShareImage("m1", 0)}"]`,
    )!
    expect(image.getAttribute("src")).toBeNull()
    expect(image.getAttribute("data-share-image-src")).toBe("/original-photo.png")
    expect(image.getAttribute("data-share-image-thumbnail-src")).toBe("/thumbnail-photo.jpg")
    expect(image.alt).toBe("photo.png")
    expect(image.width).toBe(1200)
    expect(image.height).toBe(800)
    expect(image.getAttribute("loading")).toBe("eager")
    expect(image.style.aspectRatio).toBe("1200/800")
    expect(image.className).toContain("max-h-75")
    expect(image.className).toContain("max-w-full")
    expect(image.className).toContain("object-contain")
    expect(image.parentElement?.className).toContain("w-fit")
    expect(image.parentElement?.className).toContain("border")
    expect(renderer.container.querySelectorAll('[src="/notes.txt"]')).toHaveLength(0)
    expect(renderer.container.querySelector("iframe")).toBeNull()
    expect(renderer.container.querySelector("video")).toBeNull()
    expect(renderer.container.querySelector("audio")).toBeNull()
    const files = renderer.container.querySelector('[data-testid="message-share-files-m1"]')!
    expect(files.textContent).toContain("notes.txt")
    expect(files.textContent).toContain("demo.mp4")
    expect(files.textContent).toContain("Video")
    expect(files.textContent).toContain("clip.mp3")
    expect(files.textContent).toContain("Audio")
    expect(renderer.container.querySelector('[data-testid="message-share-pages-m1"]')?.textContent)
      .toContain("Release Dashboard")
    expect(renderer.container.querySelector('[data-testid="message-share-embeds-m1"]')?.textContent)
      .toContain("Design Spec")
  })

  it.each([
    {
      count: 2,
      layout: "grid-2",
      expectedVisible: 2,
      firstColSpan2: false,
      overflow: null,
    },
    {
      count: 3,
      layout: "grid-3",
      expectedVisible: 3,
      firstColSpan2: true,
      overflow: null,
    },
    {
      count: 4,
      layout: "grid-4",
      expectedVisible: 4,
      firstColSpan2: false,
      overflow: null,
    },
    {
      count: 6,
      layout: "grid-4",
      expectedVisible: 4,
      firstColSpan2: false,
      overflow: "+2",
    },
  ] as const)("renders $count images in compact $layout grid using thumbnailUrl and capping at 4 tiles", async ({
    count,
    layout,
    expectedVisible,
    firstColSpan2,
    overflow,
  }) => {
    const attachments = Array.from({ length: count }, (_, index) => ({
      kind: "image" as const,
      name: `img-${index}.jpg`,
      url: `/orig-${index}.jpg`,
      thumbnailUrl: index === 0 ? `/thumb-${index}.jpg` : index === 1 ? undefined : `/thumb-${index}.jpg`,
      width: 4032,
      height: 3024,
    }))
    const renderer = await renderReady(message({ attachments }))
    const grid = renderer.container.querySelector('[data-testid="message-share-images-m1"]')!
    expect(grid).toHaveAttribute("data-share-image-layout", layout)
    expect(grid.className).toContain("grid-cols-2")

    const imgs = [...grid.querySelectorAll<HTMLImageElement>("img")]
    expect(imgs).toHaveLength(expectedVisible)
    expect(imgs[0]!.getAttribute("data-share-image-src")).toBe("/thumb-0.jpg")
    expect(imgs[1]!.getAttribute("data-share-image-src")).toBe("/orig-1.jpg")
    for (const img of imgs) {
      expect(img.className).toContain("object-cover")
    }
    if (firstColSpan2) {
      expect(imgs[0]!.parentElement?.className).toContain("col-span-2")
      expect(imgs[0]!.parentElement?.className).toContain("aspect-video")
      expect(imgs[1]!.parentElement?.className).toContain("aspect-4/3")
    } else {
      expect(imgs[0]!.parentElement?.className).toContain("aspect-4/3")
    }
    if (overflow) {
      expect(grid.querySelector("[data-share-image-overflow]")?.textContent).toBe(overflow)
      expect(renderer.container.querySelector(`[data-testid="${tid.messageShareImage("m1", 4)}"]`)).toBeNull()
      expect(renderer.container.querySelector(`[data-testid="${tid.messageShareImage("m1", 5)}"]`)).toBeNull()
    } else {
      expect(grid.querySelector("[data-share-image-overflow]")).toBeNull()
    }
  })

  it("keeps image previews above reactions like the live message", async () => {
    const renderer = await renderReady(message({
      content: "",
      attachments: [{ kind: "image", name: "photo.png", url: "/photo.png" }],
      reactions: [{ emoji: "👍", count: 2, me: false, userIds: [] }],
    }))

    const contextOrder = [...renderer.container.querySelectorAll(
      '[data-testid="message-share-images-m1"], [data-testid="message-share-reactions-m1"]',
    )].map((node) => node.getAttribute("data-testid"))
    expect(contextOrder).toEqual(["message-share-images-m1", "message-share-reactions-m1"])
  })

  it("renders resolved byte-backed attachment data URLs in the live ShareCard", async () => {
    const dataUrl = "data:image/png;base64,iVBORw0KGgo="
    sessionMocks.prepare.mockImplementationOnce(async (source: HTMLElement) => (
      preparedFrom(source, new Map([["content:/original-photo.png", dataUrl]]))
    ))
    const renderer = await renderReady(message({
      attachments: [
        { kind: "image", name: "photo.png", url: "/original-photo.png", width: 800, height: 600 },
      ],
    }))
    const image = renderer.container.querySelector<HTMLImageElement>(
      `[data-testid="${tid.messageShareImage("m1", 0)}"]`,
    )!
    expect(image.getAttribute("src")).toBe(dataUrl)
    expect(image.getAttribute("data-share-byte-backed")).toBe("true")
    expect(renderer.container.querySelector("[data-share-sticker-frame]")).not.toBeNull()
  })

  it("does not add empty context containers", async () => {
    const renderer = await renderReady(message())
    const card = renderer.container.querySelector("[data-share-card]")!

    expect(card.querySelectorAll('[data-testid^="message-share-"]')).toHaveLength(0)
  })

  it("keeps mobile share dialog flex-constrained with vertical scroll and wrappable inline code", async () => {
    const renderer = await renderReady(message({
      content: "Check `DAILY_TOKEN_USAGE_MAX_BREAKDOWNS` on narrow phones.",
    }))
    const dialog = renderer.container.querySelector("[data-mock-dialog-content]")!
    const body = renderer.container.querySelector("[data-share-body-id]")!
    expect(dialog.className).toContain("flex-col")
    expect(dialog.className).toContain("overflow-hidden")
    expect(dialog.className).toContain("min-w-0")
    expect(body.className).toContain("[&_code]:wrap-anywhere")
    expect(body.className).toContain("wrap-anywhere")
  })
})

describe("MessageShareDialog exports", () => {
  it("downloads the prepared PNG through the native desktop save receipt", async () => {
    const bridgeDescriptor = Object.getOwnPropertyDescriptor(window, "__TAURI__")
    const terminal = deferred<Record<string, unknown>>()
    const invoke = vi.fn(async (command: string, args: { payload: Record<string, unknown> }) => {
      const payload = args.payload
      if (command === "file_save_begin") return { attemptId: payload.attemptId }
      if (command === "file_save_write_chunk") {
        return {
          attemptId: payload.attemptId,
          sequence: Number(payload.sequence) + 1,
          bytes: Number(payload.offset) + atob(String(payload.data)).length,
        }
      }
      if (command === "file_save_commit") return terminal.promise
      if (command === "file_save_cancel") return undefined
      throw new Error(`Unexpected native command: ${command}`)
    })
    Object.defineProperty(window, "__TAURI__", {
      configurable: true,
      value: { core: { invoke } },
    })
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Macintosh")
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
    vi.mocked(domToBlob).mockResolvedValueOnce(new Blob([
      new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    ], { type: "image/png" }))

    let renderer: Awaited<ReturnType<typeof renderReady>> | undefined
    try {
      const mounted = await renderReady()
      renderer = mounted
      await act(async () => buttonWithText(mounted.container, "Download").click())
      await waitFor(() => expect(invoke).toHaveBeenCalledTimes(3))

      const attemptId = invoke.mock.calls[0]![1].payload.attemptId
      expect(attemptId).toEqual(expect.any(String))
      expect(attemptId).not.toBe("")
      expect(invoke.mock.calls).toEqual([
        ["file_save_begin", { payload: {
          attemptId, name: "alook-message-Alice.png", mime: "image/png", size: 8,
        } }],
        ["file_save_write_chunk", { payload: {
          attemptId, sequence: 0, offset: 0, data: "iVBORw0KGgo=",
        } }],
        ["file_save_commit", { payload: { attemptId, bytes: 8 } }],
      ])
      expect(toast.success).not.toHaveBeenCalled()
      await act(async () => terminal.resolve({
        attemptId,
        status: "saved",
        name: "alook-message-Alice.png",
        mime: "image/png",
        bytes: 8,
        sha256: "a".repeat(64),
        destination: "desktop",
      }))
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Saved"))
      expect(toast.error).not.toHaveBeenCalled()
      expect(domToBlob).toHaveBeenCalledTimes(1)
      expect(click).not.toHaveBeenCalled()
      expect(invoke).toHaveBeenCalledTimes(3)
    } finally {
      await act(async () => {
        renderer?.unmount()
        terminal.resolve({})
      })
      if (bridgeDescriptor) Object.defineProperty(window, "__TAURI__", bridgeDescriptor)
      else Reflect.deleteProperty(window, "__TAURI__")
    }
  })

  it("reuses one finalized PNG for consecutive Copy then Download", async () => {
    const write = vi.fn().mockResolvedValue(undefined)
    const createObjectURL = vi.fn(() => "blob:share-card")
    const revokeObjectURL = vi.fn()
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
    vi.stubGlobal("ClipboardItem", class ClipboardItem {
      constructor(readonly items: Record<string, Blob>) {}
    })
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write },
    })
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL, revokeObjectURL }))
    const renderer = await renderReady()

    await act(async () => buttonWithText(renderer.container, "Copy").click())
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Copied"))
    await act(async () => buttonWithText(renderer.container, "Download").click())
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Download started"))

    expect(sessionMocks.capture).toHaveBeenCalledTimes(1)
    expect(domToBlob).toHaveBeenCalledTimes(1)
    expect(write).toHaveBeenCalledTimes(1)
    expect(click).toHaveBeenCalledTimes(1)
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    expect(revokeObjectURL).not.toHaveBeenCalled()
  })

  it("reports rasterization failure and rejects the clipboard item promise", async () => {
    const write = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal("ClipboardItem", ClipboardItemStub)
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write },
    })
    sessionMocks.capture.mockRejectedValueOnce(new ShareImageSessionError("rasterize", true))
    const renderer = await renderReady()

    await act(async () => buttonWithText(renderer.container, "Copy").click())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(
      "Couldn't generate image — creating the image took too long",
    ))
    const item = write.mock.calls[0]?.[0]?.[0] as ClipboardItemStub | undefined
    await expect(item?.items["image/png"]).rejects.toMatchObject({ stage: "rasterize", timedOut: true })
    expect(toast.success).not.toHaveBeenCalled()
    expect(buttonWithText(renderer.container, "Copy").disabled).toBe(false)
  })

  it("aborts an active export and rejects late clipboard bytes after close", async () => {
    const rendered = deferred<Blob>()
    sessionMocks.capture.mockReturnValueOnce(rendered.promise)
    const write = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal("ClipboardItem", ClipboardItemStub)
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write },
    })
    const renderer = await renderReady()

    await act(async () => buttonWithText(renderer.container, "Copy").click())
    const dialogProps = componentMocks.dialogProps.mock.calls.at(-1)?.[0] as {
      onOpenChange: (open: boolean) => void
    }
    await act(async () => dialogProps.onOpenChange(false))
    await act(async () => rendered.resolve(new Blob(["late"], { type: "image/png" })))

    const item = write.mock.calls[0]?.[0]?.[0] as ClipboardItemStub | undefined
    await expect(item?.items["image/png"]).rejects.toThrow()
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("shows mobile copy success only after the terminal native receipt", async () => {
    const native = deferred<Record<string, unknown>>()
    const invoke = vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>(() => native.promise)
    installMobileNative(invoke)
    const renderer = await renderReady()
    const copy = buttonWithText(renderer.container, "Copy")
    const save = buttonWithText(renderer.container, "Save")

    await act(async () => copy.click())
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(1))
    expect(invoke.mock.calls[0]![0]).toBe("mobile_share_image_copy")
    expect(invoke.mock.calls[0]![1]).toEqual({ pngBase64: Buffer.from("png").toString("base64") })
    expect(copy.disabled).toBe(true)
    expect(save.disabled).toBe(true)
    expect(toast.success).not.toHaveBeenCalled()
    const attemptId = (invoke.mock.calls[0]![2] as { headers: Record<string, string> }).headers["x-attempt-id"]

    await act(async () => native.resolve({
      attemptId,
      status: "copied",
      destination: "clipboard",
    }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Copied"))
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("shows Share button on native mobile binaries in a single outline/primary row and hides it on legacy binaries", async () => {
    const legacyInvoke = vi.fn()
    installMobileNative(legacyInvoke)
    const legacyRenderer = await renderReady()
    expect(legacyRenderer.container.querySelector(`[data-testid="${tid.messageShareOut}"]`)).toBeNull()
    legacyRenderer.unmount()

    resetTransferCapabilitiesForTest()
    const nativeInvoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "file_save_begin") return { attemptId: (args!.payload as { attemptId: string }).attemptId }
      if (cmd === "file_save_write_chunk") {
        const p = args!.payload as { attemptId: string; sequence: number; offset: number; data: string }
        return {
          attemptId: p.attemptId,
          sequence: p.sequence + 1,
          bytes: p.offset + Buffer.from(p.data, "base64").byteLength,
        }
      }
      if (cmd === "file_save_commit_action") {
        const p = args!.payload as { attemptId: string; bytes: number; action: string }
        expect(p.action).toBe("share_out")
        return {
          attemptId: p.attemptId, status: "started", name: "alook-message-Alice.png",
          mime: "image/png", bytes: p.bytes, sha256: "d".repeat(64), destination: "share",
        }
      }
      throw new Error(`unexpected ${cmd}`)
    })
    installMobileNative(nativeInvoke, {
      saveToPhotos: true, saveVideoToPhotos: true, saveToFiles: true, shareOut: true, copyImage: true,
    })
    const renderer = await renderReady()
    const shareButton = await waitFor(() => {
      const btn = renderer.container.querySelector<HTMLButtonElement>(`[data-testid="${tid.messageShareOut}"]`)
      expect(btn).not.toBeNull()
      return btn!
    })
    const saveButton = renderer.container.querySelector<HTMLButtonElement>(`[data-testid="${tid.messageShareSave}"]`)!
    const copyButton = renderer.container.querySelector<HTMLButtonElement>(`[data-testid="${tid.messageShareCopy}"]`)!
    expect(saveButton.dataset.variant).toBe("outline")
    expect(shareButton.dataset.variant).toBe("outline")
    expect(copyButton.dataset.variant).toBe("default")
    expect(saveButton.textContent).toBe("Save")
    expect(shareButton.textContent).toBe("Share")
    expect(copyButton.textContent).toBe("Copy")
    expect(saveButton.parentElement?.className).toContain("flex-nowrap")
    expect(saveButton.className).toContain("flex-1")
    expect(saveButton.className).toContain("sm:flex-none")
    await act(async () => shareButton.click())
    await waitFor(() => expect(nativeInvoke).toHaveBeenCalledWith("file_save_commit_action", expect.anything()))
    renderer.unmount()

    sessionMocks.capture.mockRejectedValueOnce(new Error("share failed"))
    const failingRenderer = await renderReady()
    const failingShareBtn = await waitFor(() => {
      const btn = failingRenderer.container.querySelector<HTMLButtonElement>(`[data-testid="${tid.messageShareOut}"]`)
      expect(btn).not.toBeNull()
      return btn!
    })
    await act(async () => failingShareBtn.click())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Couldn’t share"))
  })

  it.each([
    ["photos", "Saved to Photos"],
    ["pictures", "Saved to Pictures/Alook"],
    ["document", "Saved"],
  ] as const)("maps the mobile %s receipt to exact save feedback", async (destination, feedback) => {
    const invoke = vi.fn(async (_command: string, _args: { pngBase64: string }, options: {
      headers: Record<string, string>
    }) => ({
      attemptId: options.headers["x-attempt-id"],
      status: "saved",
      destination,
    }))
    installMobileNative(invoke)
    const renderer = await renderReady()

    await act(async () => buttonWithText(renderer.container, "Save").click())

    expect(invoke).toHaveBeenCalledTimes(1)
    expect(invoke.mock.calls[0]![0]).toBe("mobile_share_image_save")
    expect(invoke.mock.calls[0]![1]).toEqual({ pngBase64: Buffer.from("png").toString("base64") })
    expect(decodeURIComponent(invoke.mock.calls[0]![2].headers["x-filename"])).toBe("alook-message-Alice.png")
    expect(toast.success).toHaveBeenCalledWith(feedback)
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("keeps mobile cancellation silent and re-enables both actions", async () => {
    const invoke = vi.fn().mockRejectedValue({ code: "cancelled", message: "cancelled" })
    installMobileNative(invoke)
    const renderer = await renderReady()

    await act(async () => buttonWithText(renderer.container, "Save").click())

    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
    expect(buttonWithText(renderer.container, "Copy").disabled).toBe(false)
    expect(buttonWithText(renderer.container, "Save").disabled).toBe(false)
  })

  it("shows mobile permission and oversize failures without success", async () => {
    const denied = vi.fn().mockRejectedValue({ code: "permission_denied", message: "denied" })
    installMobileNative(denied)
    let renderer = await renderReady()

    await act(async () => buttonWithText(renderer.container, "Save").click())
    expect(toast.error).toHaveBeenCalledWith(
      "Couldn’t save — allow Photos access in Settings",
    )
    expect(toast.success).not.toHaveBeenCalled()

    renderer.unmount()
    vi.mocked(toast.error).mockReset()
    const invoke = vi.fn()
    installMobileNative(invoke)
    sessionMocks.capture.mockResolvedValueOnce({
      type: "image/png",
      size: 10 * 1024 * 1024 + 1,
    } as Blob)
    renderer = await renderReady()
    await act(async () => buttonWithText(renderer.container, "Copy").click())
    expect(toast.error).toHaveBeenCalledWith("Image is too large — select fewer messages")
    expect(toast.success).not.toHaveBeenCalled()
    expect(invoke).not.toHaveBeenCalled()
  })

  it("keeps the first mobile action as sole owner during overlap", async () => {
    const native = deferred<Record<string, unknown>>()
    const invoke = vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>(() => native.promise)
    installMobileNative(invoke)
    const renderer = await renderReady()
    const copy = buttonWithText(renderer.container, "Copy")
    const save = buttonWithText(renderer.container, "Save")

    act(() => {
      copy.click()
      save.click()
    })
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(1))
    expect(invoke.mock.calls[0]![0]).toBe("mobile_share_image_copy")
    const attemptId = (invoke.mock.calls[0]![2] as { headers: Record<string, string> }).headers["x-attempt-id"]
    await act(async () => native.resolve({
      attemptId,
      status: "copied",
      destination: "clipboard",
    }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
  })

  it("suppresses late mobile feedback after close", async () => {
    const native = deferred<Record<string, unknown>>()
    const invoke = vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>(() => native.promise)
    installMobileNative(invoke)
    const renderer = await renderReady()

    await act(async () => buttonWithText(renderer.container, "Save").click())
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(1))
    const dialogProps = componentMocks.dialogProps.mock.calls.at(-1)?.[0] as {
      onOpenChange: (open: boolean) => void
    }
    act(() => dialogProps.onOpenChange(false))
    const attemptId = (invoke.mock.calls[0]![2] as { headers: Record<string, string> }).headers["x-attempt-id"]
    await act(async () => native.resolve({
      attemptId,
      status: "saved",
      destination: "photos",
    }))
    await act(async () => Promise.resolve())

    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it.each([
    ["Copy", "Download", "Copied"],
    ["Download", "Copy", "Download started"],
  ] as const)("keeps %s as first winner when %s overlaps", async (first, second, feedback) => {
    const rendered = deferred<Blob>()
    sessionMocks.capture.mockReturnValueOnce(rendered.promise)
    const write = installWebClipboard()
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
    vi.stubGlobal("URL", Object.assign(URL, {
      createObjectURL: vi.fn(() => "blob:share-card"),
      revokeObjectURL: vi.fn(),
    }))
    const renderer = await renderReady()
    const firstButton = buttonWithText(renderer.container, first)
    const secondButton = buttonWithText(renderer.container, second)

    act(() => {
      firstButton.click()
      secondButton.click()
    })
    await act(async () => rendered.resolve(new Blob(["png"], { type: "image/png" })))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(feedback))

    if (first === "Copy") {
      expect(write).toHaveBeenCalledTimes(1)
      expect(click).not.toHaveBeenCalled()
    } else {
      expect(click).toHaveBeenCalledTimes(1)
      expect(write).not.toHaveBeenCalled()
    }
  })

  it("releases a failed action so Copy can retry the finalized PNG", async () => {
    const write = installWebClipboard(vi.fn()
      .mockRejectedValueOnce(new Error("clipboard denied"))
      .mockResolvedValueOnce(undefined))
    const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
    vi.stubGlobal("URL", Object.assign(URL, {
      createObjectURL: vi.fn(() => "blob:share-card"),
      revokeObjectURL: vi.fn(),
    }))
    const renderer = await renderReady()

    await act(async () => buttonWithText(renderer.container, "Copy").click())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(
      "Couldn’t copy — try Download instead",
    ))
    await act(async () => buttonWithText(renderer.container, "Copy").click())
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Copied"))

    expect(sessionMocks.capture).toHaveBeenCalledTimes(1)
    expect(write).toHaveBeenCalledTimes(2)
    const copy = renderer.container.querySelector<HTMLButtonElement>(`[data-testid="${tid.messageShareCopy}"]`)!
    const save = buttonWithText(renderer.container, "Download")
    await waitFor(() => { expect(copy).toBeEnabled(); expect(save).toBeEnabled() })
    act(() => { save.click(); copy.click() })
    await waitFor(() => expect(download).toHaveBeenCalledOnce())
    expect(write).toHaveBeenCalledTimes(2)
    expect(sessionMocks.capture).toHaveBeenCalledTimes(1)
  })

  it("suppresses a late raster result after unmount", async () => {
    const rendered = deferred<Blob>()
    sessionMocks.capture.mockReturnValueOnce(rendered.promise)
    const write = installWebClipboard()
    const renderer = await renderReady()

    await act(async () => buttonWithText(renderer.container, "Copy").click())
    renderer.unmount()
    await act(async () => rendered.resolve(new Blob(["late"], { type: "image/png" })))

    const item = write.mock.calls[0]?.[0]?.[0] as ClipboardItemStub | undefined
    await expect(item?.items["image/png"]).rejects.toThrow()
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("suppresses late feedback after close once Clipboard API is in flight", async () => {
    const write = deferred<void>()
    installWebClipboard(vi.fn(() => write.promise))
    const renderer = await renderReady()

    await act(async () => buttonWithText(renderer.container, "Copy").click())
    await waitFor(() => expect(navigator.clipboard.write).toHaveBeenCalledTimes(1))
    const dialogProps = componentMocks.dialogProps.mock.calls.at(-1)?.[0] as {
      onOpenChange: (open: boolean) => void
    }
    act(() => dialogProps.onOpenChange(false))
    await act(async () => write.resolve())
    await act(async () => Promise.resolve())

    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("does not confirm a failed image download", async () => {
    sessionMocks.capture.mockRejectedValueOnce(new ShareImageSessionError("rasterize"))
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
    const renderer = await renderReady()

    await act(async () => buttonWithText(renderer.container, "Download").click())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(
      "Couldn't generate image — creating the image failed",
    ))

    expect(click).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("locks ShareCard to fixed 560px with zero sm: breakpoints, no width switcher, and no muted ScrollArea backdrop", async () => {
    const renderer = await renderReady()
    const card = renderer.container.querySelector<HTMLElement>("[data-share-card]")!
    const scrollArea = renderer.container.querySelector<HTMLElement>('[data-slot="scroll-area"]')!

    expect(renderer.container.querySelector('[role="tablist"]')).toBeNull()
    expect(renderer.container.querySelector('[role="radiogroup"]')).toBeNull()
    expect(renderer.container.querySelector("[data-share-preview-meta]")).toBeNull()
    expect(scrollArea.className).not.toContain("bg-muted")
    expect(card.dataset.shareCardWidth).toBe("560")
    expect(card.style.width).toBe("560px")
    expect(card.style.minWidth).toBe("560px")
    expect(card.style.maxWidth).toBe("560px")

    // Verify zero sm: responsive breakpoint utility classes exist on ShareCard or its descendants.
    const cardElements = [card, ...card.querySelectorAll<HTMLElement>("*")]
    for (const element of cardElements) {
      const className = typeof element.className === "string" ? element.className : ""
      expect(className).not.toMatch(/\bsm:/)
    }
  })

  it("scales preview proportionally in narrow stages while supporting highlights and exporting unscaled 560px width", async () => {
    let observerCallback: ResizeObserverCallback | null = null
    class MockResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        observerCallback = callback
      }
      observe = vi.fn()
      disconnect = vi.fn()
      unobserve = vi.fn()
    }
    vi.stubGlobal("ResizeObserver", MockResizeObserver)
    const write = installWebClipboard()

    const renderer = await renderReady(message({ content: "Highlight this fixed width share card text" }))
    const stage = renderer.container.querySelector<HTMLElement>("[data-share-preview-stage]")!
    const card = renderer.container.querySelector<HTMLElement>("[data-share-card]")!
    const body = renderer.container.querySelector<HTMLElement>("[data-share-body-id]")!
    const textNode = body.querySelector("[data-mock-message-body]")!.firstChild as Text

    // Simulate a 340px mobile preview stage and 200px tall card.
    Object.defineProperty(stage, "clientWidth", { get: () => 340, configurable: true })
    Object.defineProperty(card, "offsetHeight", { get: () => 200, configurable: true })
    Object.defineProperty(card, "scrollHeight", { get: () => 200, configurable: true })
    act(() => {
      observerCallback?.([], {} as ResizeObserver)
    })

    const frame = renderer.container.querySelector<HTMLElement>("[data-share-preview-frame]")!
    const transform = renderer.container.querySelector<HTMLElement>("[data-share-preview-transform]")!
    expect(Number(frame.dataset.sharePreviewScale)).toBeCloseTo(340 / 560, 3)
    expect(frame.style.width).toBe("340px")
    expect(frame.style.height).toBe(`${Math.ceil(200 * (340 / 560))}px`)
    expect(transform.style.transform).toContain("scale(")

    // Highlight text inside the proportionally scaled card.
    const range = document.createRange()
    range.setStart(textNode, 0)
    range.setEnd(textNode, 9)
    vi.spyOn(window, "getSelection").mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => range,
      removeAllRanges: vi.fn(),
    } as unknown as Selection)
    act(() => {
      body.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }))
    })
    expect(body.querySelectorAll("mark[data-hl]")).toHaveLength(1)
    expect(body.querySelector("mark[data-hl]")?.textContent).toBe("Highlight")

    await act(async () => buttonWithText(renderer.container, "Copy").click())
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Copied"))
    expect(write).toHaveBeenCalledTimes(1)
    expect(sessionMocks.capture).toHaveBeenCalledTimes(1)
    expect((sessionMocks.capture.mock.calls[0]![0] as HTMLElement).dataset.shareCardWidth).toBe("560")
    expect(domToBlob).toHaveBeenCalledTimes(1)
  })
})

describe("share image action helpers", () => {

  it.each([
    ["source", "preparing the preview"],
    ["assets", "preparing images"],
    ["fonts", "loading fonts"],
    ["freeze", "preparing the image"],
    ["rasterize", "creating the image"],
  ] as const)("maps %s failures to stage-specific feedback", (stage, copy) => {
    expect(shareCardRenderErrorMessage(new ShareImageSessionError(stage))).toBe(
      `Couldn't generate image — ${copy} failed`,
    )
    expect(shareCardRenderErrorMessage(new ShareImageSessionError(stage, true))).toBe(
      `Couldn't generate image — ${copy} took too long`,
    )
  })

  it("maps asset budget failures to actionable guidance", () => {
    const budgetCause = Object.assign(new Error("Share image assets exceed the decoded pixel limit"), {
      name: "ShareImageSessionBudgetError",
    })
    expect(shareCardRenderErrorMessage(new ShareImageSessionError("assets", false, budgetCause))).toBe(
      "Selected images are too large — select fewer messages or images",
    )
  })

  it("writes web PNG bytes through one Clipboard API call", async () => {
    const write = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal("ClipboardItem", class ClipboardItem {
      constructor(readonly items: Record<string, Blob>) {}
    })
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write },
    })
    const blob = new Blob(["png"], { type: "image/png" })

    await writeShareCardToClipboard(blob)

    expect(write).toHaveBeenCalledTimes(1)
    expect(write.mock.calls[0]![0]).toHaveLength(1)
    expect(write.mock.calls[0]![0]![0].items).toEqual({ "image/png": blob })
  })

  it("forwards PNG bytes once through the guarded desktop clipboard command", async () => {
    const invoke = vi.fn().mockResolvedValue(undefined)
    const webWrite = vi.fn()
    vi.stubGlobal("window", {
      __TAURI__: { core: { invoke } },
    })
    vi.stubGlobal("navigator", { userAgent: "Macintosh", clipboard: { write: webWrite } })
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])

    await writeShareCardToClipboard(new Blob([bytes], { type: "image/png" }))

    expect(invoke).toHaveBeenCalledTimes(1)
    expect(invoke.mock.calls[0]![0]).toBe("desktop_clipboard_write_image")
    expect(invoke.mock.calls[0]![1]).toEqual({ pngBase64: Buffer.from(bytes).toString("base64") })
    expect(webWrite).not.toHaveBeenCalled()
  })

  it("rejects oversize PNGs on desktop before invoking native binary clipboard IPC", async () => {
    const invoke = vi.fn()
    const webWrite = vi.fn()
    vi.stubGlobal("window", {
      __TAURI__: { core: { invoke } },
    })
    vi.stubGlobal("navigator", { userAgent: "Macintosh", clipboard: { write: webWrite } })
    const oversized = {
      type: "image/png",
      size: 10 * 1024 * 1024 + 1,
      arrayBuffer: vi.fn(),
    } as unknown as Blob

    await expect(writeShareCardToClipboard(oversized)).rejects.toMatchObject({ code: "image_too_large" })
    expect(invoke).not.toHaveBeenCalled()
    expect(webWrite).not.toHaveBeenCalled()
  })

  it("falls back to Web Clipboard after a recoverable native desktop rejection when Web Clipboard is available", async () => {
    const failure = new Error("native clipboard rejected")
    const invoke = vi.fn().mockRejectedValue(failure)
    const webWrite = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal("window", {
      __TAURI__: { core: { invoke } },
    })
    vi.stubGlobal("navigator", { userAgent: "Macintosh", clipboard: { write: webWrite } })
    vi.stubGlobal("ClipboardItem", ClipboardItemStub)

    await writeShareCardToClipboard(new Blob(["png"], { type: "image/png" }))

    expect(invoke).toHaveBeenCalledTimes(1)
    expect(webWrite).toHaveBeenCalledTimes(1)
  })

  it("propagates native desktop rejection when Web Clipboard is unavailable", async () => {
    const failure = new Error("native clipboard rejected")
    const invoke = vi.fn().mockRejectedValue(failure)
    vi.stubGlobal("window", {
      __TAURI__: { core: { invoke } },
    })
    vi.stubGlobal("navigator", { userAgent: "Macintosh" })

    await expect(writeShareCardToClipboard(new Blob(["png"], { type: "image/png" }))).rejects.toBe(failure)

    expect(invoke).toHaveBeenCalledTimes(1)
  })

  it("falls back to Web Clipboard when the native invoke bridge is missing and fails if Web Clipboard is unavailable", async () => {
    const webWrite = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal("window", { __TAURI__: {} })
    vi.stubGlobal("navigator", { userAgent: "Macintosh", clipboard: { write: webWrite } })
    vi.stubGlobal("ClipboardItem", ClipboardItemStub)
    const blob = new Blob(["png"], { type: "image/png" })

    await writeShareCardToClipboard(blob)
    expect(webWrite).toHaveBeenCalledTimes(1)

    vi.stubGlobal("navigator", { userAgent: "Macintosh" })
    await expect(writeShareCardToClipboard(blob)).rejects.toThrow()
  })
})

describe("MessageShareDialog background pre-render", () => {
  afterEach(() => {
    document.documentElement.className = ""
    document.documentElement.removeAttribute("data-theme-mode")
    vi.useRealTimers()
  })

  async function renderReadyFakeTimers() {
    const renderer = renderMessage()
    for (let i = 0; i < 6; i += 1) {
      if (renderer.container.querySelector('[data-share-session-state="ready"]')) break
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1)
      })
    }
    expect(renderer.container.querySelector('[data-share-session-state="ready"]')).not.toBeNull()
    return renderer
  }

  it("waits for post-settle idle before pre-rendering and reuses the cached PNG on tap", async () => {
    vi.useFakeTimers()
    const idleCallbacks: IdleRequestCallback[] = []
    const requestIdleCallback = vi.fn((cb: IdleRequestCallback) => {
      idleCallbacks.push(cb)
      return idleCallbacks.length
    })
    const cancelIdleCallback = vi.fn()
    vi.stubGlobal("requestIdleCallback", requestIdleCallback)
    vi.stubGlobal("cancelIdleCallback", cancelIdleCallback)

    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
    vi.stubGlobal("URL", Object.assign(URL, {
      createObjectURL: vi.fn(() => "blob:warm-png"),
      revokeObjectURL: vi.fn(),
    }))

    const renderer = await renderReadyFakeTimers()
    expect(sessionMocks.capture).not.toHaveBeenCalled()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(200)
    })
    expect(sessionMocks.capture).not.toHaveBeenCalled()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(50)
    })
    expect(requestIdleCallback).toHaveBeenCalledTimes(1)
    expect(sessionMocks.capture).not.toHaveBeenCalled()

    await act(async () => {
      idleCallbacks[0]!({ didTimeout: false, timeRemaining: () => 50 })
      await Promise.resolve()
    })
    expect(sessionMocks.capture).toHaveBeenCalledTimes(1)

    await act(async () => {
      buttonWithText(renderer.container, "Download").click()
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(sessionMocks.capture).toHaveBeenCalledTimes(1)
    expect(click).toHaveBeenCalledTimes(1)
    expect(toast.success).toHaveBeenCalledWith("Download started")
  })

  it("deduplicates a mid-render tap onto the in-flight pre-render promise", async () => {
    vi.useFakeTimers()
    vi.stubGlobal("requestIdleCallback", undefined)
    const inFlight = deferred<Blob>()
    sessionMocks.capture.mockReturnValueOnce(inFlight.promise)
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
    vi.stubGlobal("URL", Object.assign(URL, {
      createObjectURL: vi.fn(() => "blob:dedupe"),
      revokeObjectURL: vi.fn(),
    }))

    const renderer = await renderReadyFakeTimers()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250)
    })
    expect(sessionMocks.capture).toHaveBeenCalledTimes(1)

    await act(async () => {
      buttonWithText(renderer.container, "Download").click()
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(sessionMocks.capture).toHaveBeenCalledTimes(1)

    await act(async () => {
      inFlight.resolve(new Blob(["warm"], { type: "image/png" }))
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(click).toHaveBeenCalledTimes(1)
    expect(toast.success).toHaveBeenCalledWith("Download started")
  })

  it("aborts pre-render on close or theme change and retries silently failed pre-renders", async () => {
    vi.useFakeTimers()
    vi.stubGlobal("requestIdleCallback", undefined)
    let capturedSignal: AbortSignal | undefined
    sessionMocks.capture
      .mockImplementationOnce(async (_node, _css, _rasterize, opts?: { signal?: AbortSignal }) => {
        capturedSignal = opts?.signal
        throw new ShareImageSessionError("rasterize")
      })
      .mockResolvedValueOnce(new Blob(["retry-ok"], { type: "image/png" }))
      .mockImplementationOnce((_node, _css, _rasterize, opts?: { signal?: AbortSignal }) => {
        capturedSignal = opts?.signal
        return new Promise<Blob>(() => {})
      })

    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
    vi.stubGlobal("URL", Object.assign(URL, {
      createObjectURL: vi.fn(() => "blob:retry"),
      revokeObjectURL: vi.fn(),
    }))

    const renderer = await renderReadyFakeTimers()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250)
    })
    expect(sessionMocks.capture).toHaveBeenCalledTimes(1)
    expect(toast.error).not.toHaveBeenCalled()

    await act(async () => {
      buttonWithText(renderer.container, "Download").click()
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(sessionMocks.capture).toHaveBeenCalledTimes(2)
    expect(click).toHaveBeenCalledTimes(1)

    // Theme attribute change invalidates the cached PNG key and triggers fresh post-settle pre-render.
    await act(async () => {
      document.documentElement.classList.add("dark")
      document.documentElement.setAttribute("data-theme-mode", "dark")
      await Promise.resolve()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250)
    })
    expect(sessionMocks.capture).toHaveBeenCalledTimes(3)
    expect(capturedSignal?.aborted).toBe(false)

    // Closing the dialog immediately aborts the in-flight pre-render signal.
    const dialogProps = componentMocks.dialogProps.mock.calls.at(-1)?.[0] as {
      onOpenChange: (open: boolean) => void
    }
    await act(async () => {
      dialogProps.onOpenChange(false)
    })
    expect(capturedSignal?.aborted).toBe(true)
  })
})
