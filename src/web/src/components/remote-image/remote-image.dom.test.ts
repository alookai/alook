import {
  community_messages_share_external_image,
} from "#paraglide/messages/community_messages_share_external_image"
import { setLocale } from "#paraglide/runtime"
import React from "react"
import { ImageOff } from "@/components/icons/lucide";
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import { RemoteContentImage, RemoteIdentityImage } from "./remote-image"
import {
  clearKnownLoadedImageSources,
  getMediaCacheAdapter,
  MediaCacheAdapterContext,
  registerMediaCacheAdapter,
  type MediaCacheAdapter,
} from "./remote-image-attempt"
import { scheduleBlobUrlRevoke } from "@/lib/community/media/blob-url-lease"
import { RemoteMarkdownImage } from "./remote-markdown-image"
import { ShareImagePreparationContext, ShareImageResolvedAssetsContext } from "./share-image-context"
import { ApplicationOwnerProvider, createApplicationOwner } from "@/lib/application-owner"
import { AgentAvatar } from "@/components/avatar/agent-avatar"
import { AnimatedAvatar } from "@/components/avatar/animated-avatar"
import { ServerIcon } from "@/components/community/server-icon"

function setImageMetrics(
  image: HTMLImageElement,
  decode: () => Promise<void> = () => Promise.resolve(),
  naturalWidth = 320,
  naturalHeight = 200,
) {
  Object.defineProperties(image, {
    decode: { configurable: true, value: decode },
    naturalWidth: { configurable: true, value: naturalWidth },
    naturalHeight: { configurable: true, value: naturalHeight },
  })
}

function contentImage(container: HTMLElement) {
  return container.querySelector<HTMLImageElement>('[data-remote-image-kind="content"]')!
}

afterEach(() => {
  clearKnownLoadedImageSources()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("remote image state adapters", () => {
  const identityElement = (src: string, identityKey = "peer") => React.createElement(RemoteIdentityImage, {
    src, identityKey, alt: "Peer", profilePhoto: true, "data-testid": "identity-photo",
  })
  const sourceImage = (container: HTMLElement, src: string) => [...container.querySelectorAll<HTMLImageElement>("img")]
    .find((image) => image.getAttribute("src") === src)!
  const makeReady = async (image: HTMLImageElement) => {
    setImageMetrics(image)
    fireEvent.load(image)
    await act(async () => { await Promise.resolve() })
  }

  const Activity = React.Activity as React.ComponentType<{
    mode: "visible" | "hidden"
    children?: React.ReactNode
  }>

  it.each([false, true])("preserves a ready identity image through Activity (StrictMode: %s)", async (strict) => {
    const tree = (mode: "visible" | "hidden") => {
      const activity = React.createElement(Activity, { mode }, identityElement("/activity-ready.png"))
      return strict ? React.createElement(React.StrictMode, null, activity) : activity
    }
    const rendered = render(tree("visible"))
    const image = sourceImage(rendered.container, "/activity-ready.png")
    await makeReady(image)
    rendered.rerender(tree("hidden"))
    expect(image.isConnected).toBe(true)
    expect(image).not.toBeVisible()
    rendered.rerender(tree("visible"))
    expect(sourceImage(rendered.container, "/activity-ready.png")).toBe(image)
    expect(image).toHaveAttribute("data-remote-image-state", "ready")

    expect(image).toBeVisible()
  })

  it.each([false, true])("settles an image that finishes loading while Activity is hidden (StrictMode: %s)", async (strict) => {
    const tree = (mode: "visible" | "hidden") => {
      const activity = React.createElement(Activity, { mode }, identityElement("/activity-pending.png"))
      return strict ? React.createElement(React.StrictMode, null, activity) : activity
    }
    const rendered = render(tree("visible"))
    const image = sourceImage(rendered.container, "/activity-pending.png")
    expect(image).toHaveAttribute("data-remote-image-state", "pending")
    rendered.rerender(tree("hidden"))
    Object.defineProperty(image, "complete", { configurable: true, value: true })
    const decode = vi.fn(() => Promise.resolve())
    setImageMetrics(image, decode)
    fireEvent.load(image)
    await act(async () => { await Promise.resolve() })
    expect(image).toHaveAttribute("data-remote-image-state", "pending")
    rendered.rerender(tree("visible"))
    expect(sourceImage(rendered.container, "/activity-pending.png")).toBe(image)
    expect(image).toHaveAttribute("data-remote-image-state", "ready")

    expect(decode).not.toHaveBeenCalled()
  })

  it("keeps a retired decode from failing the ready image after Activity resumes", async () => {
    const tree = (mode: "visible" | "hidden") =>
      React.createElement(Activity, { mode }, identityElement("/activity-decode.png"))
    const rendered = render(tree("visible"))
    const image = sourceImage(rendered.container, "/activity-decode.png")
    let reject!: (reason: Error) => void
    const pending = new Promise<void>((_, fail) => { reject = fail })
    setImageMetrics(image, () => pending)
    fireEvent.load(image)
    rendered.rerender(tree("hidden"))
    Object.defineProperty(image, "complete", { configurable: true, value: true })
    rendered.rerender(tree("visible"))
    expect(image).toHaveAttribute("data-remote-image-state", "ready")
    await act(async () => { reject(new Error("retired decode")); await pending.catch(() => {}) })
    expect(image).toHaveAttribute("data-remote-image-state", "ready")

  })

  it("updates the source while hidden and retires a changed identity", async () => {
    const tree = (mode: "visible" | "hidden", src: string, peer = "peer-a") =>
      React.createElement(Activity, { mode }, identityElement(src, peer))
    const rendered = render(tree("visible", "/peer?v=1"))
    const image = sourceImage(rendered.container, "/peer?v=1")
    await makeReady(image)
    rendered.rerender(tree("hidden", "/peer?v=1"))
    rendered.rerender(tree("hidden", "/peer?v=2"))
    rendered.rerender(tree("visible", "/peer?v=2"))
    expect(sourceImage(rendered.container, "/peer?v=2")).toBe(image)
    await makeReady(image)
    expect(image).toHaveAttribute("data-remote-image-state", "ready")
    rendered.rerender(tree("hidden", "/peer?v=2"))
    rendered.rerender(tree("hidden", "/other-peer?v=1", "peer-b"))
    rendered.rerender(tree("visible", "/other-peer?v=1", "peer-b"))
    expect(image.isConnected).toBe(false)
    const replacement = sourceImage(rendered.container, "/other-peer?v=1")
    expect(replacement).not.toBe(image)

    await makeReady(replacement)

  })

  it("recovers a failed image after online occurs while Activity is hidden", async () => {
    const tree = (mode: "visible" | "hidden") =>
      React.createElement(Activity, { mode }, identityElement("/activity-error?v=1"))
    const rendered = render(tree("visible"))
    const image = sourceImage(rendered.container, "/activity-error?v=1")
    fireEvent.error(image)
    expect(image).toHaveAttribute("data-remote-image-state", "error")
    rendered.rerender(tree("hidden"))
    fireEvent(window, new Event("online"))
    expect(image).toHaveAttribute("data-remote-image-state", "error")
    rendered.rerender(tree("visible"))
    expect(sourceImage(rendered.container, "/activity-error?v=1")).toBe(image)
    expect(image).toHaveAttribute("data-remote-image-state", "pending")
    await makeReady(image)

  })

  it("settles a complete cached identity synchronously without another decode", () => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "decode")
    const decode = vi.fn(() => new Promise<void>(() => {}))
    Object.defineProperty(HTMLImageElement.prototype, "decode", { configurable: true, value: decode })
    vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(true)
    vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(40)
    vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(40)
    try {
      for (let mount = 0; mount < 2; mount++) {
        const rendered = render(identityElement("/cached.png"))
        expect(sourceImage(rendered.container, "/cached.png")).toHaveAttribute("data-remote-image-state", "ready")

        rendered.unmount()
      }
      expect(decode).not.toHaveBeenCalled()
    } finally {
      if (descriptor) Object.defineProperty(HTMLImageElement.prototype, "decode", descriptor)
      else delete (HTMLImageElement.prototype as Partial<HTMLImageElement>).decode
    }
  })

  it.each([false, true])("settles content and Markdown cached readiness synchronously (StrictMode: %s)", (strict) => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "decode")
    const decode = vi.fn(() => new Promise<void>(() => {}))
    Object.defineProperty(HTMLImageElement.prototype, "decode", { configurable: true, value: decode })
    vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(true)
    vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(40)
    vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(40)
    const owner = createApplicationOwner("cached-content-viewer")
    try {
      const tree = React.createElement(ApplicationOwnerProvider, { owner },
        React.createElement(RemoteContentImage, { src: "/cached-content.png", alt: "Content" }),
        React.createElement(RemoteMarkdownImage, { src: "/cached-markdown.png", alt: "Markdown" }),
      )
      for (let mount = 0; mount < 2; mount++) {
        const rendered = render(strict ? React.createElement(React.StrictMode, null, tree) : tree)
        const images = [...rendered.container.querySelectorAll("img")]
        expect(images).toHaveLength(2)
        expect(images.map(image => image.getAttribute("src")).sort()).toEqual(["/cached-content.png", "/cached-markdown.png"].sort())
        expect(images.every((image) => image.dataset.remoteImageState === "ready")).toBe(true)

        expect(rendered.container.querySelector("[data-remote-image-placeholder]")).toBeNull()
        rendered.unmount()
      }
      expect(decode).not.toHaveBeenCalled()
    } finally {
      owner.queryClient.clear()
      if (descriptor) Object.defineProperty(HTMLImageElement.prototype, "decode", descriptor)
      else delete (HTMLImageElement.prototype as Partial<HTMLImageElement>).decode
    }
  })

  it.each([
    { name: "content", element: (src: string, alt: string) => React.createElement(RemoteContentImage, { src, alt }) },
    { name: "Markdown", element: (src: string, alt: string) => React.createElement(RemoteMarkdownImage, { src, alt }) },
  ])("keeps the same ready $name node on a same-source update and recovers the exact URL on online", async ({ element }) => {
    const source = "/same.png?v=2&size=40"
    const rendered = renderCommunity(element(source, "Before"))
    const original = contentImage(rendered.container)
    await makeReady(original)
    rendered.rerender(element(source, "After"))
    expect(contentImage(rendered.container)).toBe(original)
    fireEvent(window, new Event("online"))
    expect(contentImage(rendered.container)).toBe(original)
    expect(original).toHaveAttribute("data-remote-image-state", "ready")

    rendered.rerender(element("/failed.png?v=3&size=40", "Failed"))
    const failed = contentImage(rendered.container)
    fireEvent.error(failed)
    fireEvent(window, new Event("online"))
    const retried = contentImage(rendered.container)
    expect(retried).not.toBe(failed)
    expect(retried).toHaveAttribute("src", "/failed.png?v=3&size=40")
    expect(retried).toHaveAttribute("data-remote-image-state", "pending")
    await makeReady(retried)
    expect(retried).toHaveAttribute("data-remote-image-state", "ready")
  })

  it.each([
    { name: "identity", element: () => identityElement("/share.png") },
    { name: "content", element: () => React.createElement(RemoteContentImage, { src: "/share.png", alt: "Content" }) },
    { name: "Markdown", element: () => React.createElement(RemoteMarkdownImage, { src: "/share.png", alt: "Markdown" }) },
  ])("retires $name readiness and keeps its URL inert throughout share preparation and online", async ({ element }) => {
    const tree = (preparing: boolean) => React.createElement(ShareImagePreparationContext, { value: preparing }, element())
    const rendered = renderCommunity(tree(false))
    const live = rendered.container.querySelector<HTMLImageElement>("img")!
    await makeReady(live)
    rendered.rerender(tree(true))
    const inert = rendered.container.querySelector<HTMLImageElement>("img")!
    expect(inert).not.toBe(live)
    expect(live.isConnected).toBe(false)
    expect(inert).not.toHaveAttribute("src")
    expect(inert).toHaveAttribute("data-share-image-src", "/share.png")
    fireEvent(window, new Event("online"))
    fireEvent.load(inert)
    expect(rendered.container.querySelector("img")).toBe(inert)
    expect(inert).not.toHaveAttribute("src")
    expect(inert).toHaveAttribute("data-remote-image-state", "pending")
    rendered.rerender(tree(false))
    const resumed = rendered.container.querySelector<HTMLImageElement>("img")!
    expect(resumed).not.toBe(inert)
    expect(resumed).toHaveAttribute("src", "/share.png")
    expect(resumed).toHaveAttribute("data-remote-image-state", "pending")
  })

  it.each([
    { complete: true, width: 0, height: 0, currentSrc: "", status: "error" },
    { complete: false, width: 40, height: 40, currentSrc: "", status: "pending" },
    { complete: true, width: 40, height: 40, currentSrc: "https://wrong.example/old.png", status: "pending" },
  ])("checks complete, current source and natural pixels before cached readiness: %j", ({ complete, width, height, currentSrc, status }) => {
    vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(complete)
    vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(width)
    vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(height)
    vi.spyOn(HTMLImageElement.prototype, "currentSrc", "get").mockReturnValue(currentSrc)
    const rendered = render(React.createElement(RemoteContentImage, { src: "/current.png", alt: "Current" }))
    expect(contentImage(rendered.container)).toHaveAttribute("data-remote-image-state", status)

  })

  it("keeps the same ready identity node when only its props update", async () => {
    const rendered = render(identityElement("/peer?v=1"))
    const original = sourceImage(rendered.container, "/peer?v=1")
    await makeReady(original)
    rendered.rerender(identityElement("/peer?v=1"))
    expect(sourceImage(rendered.container, "/peer?v=1")).toBe(original)

    expect(rendered.container.querySelectorAll("img")).toHaveLength(1)
  })

  it("keeps one identity host through native source replacement", async () => {
    const rendered = render(identityElement("/peer?v=1"))
    const original = sourceImage(rendered.container, "/peer?v=1")
    await makeReady(original)
    rendered.rerender(identityElement("/peer?v=2"))
    expect(original.isConnected).toBe(true)
    expect(sourceImage(rendered.container, "/peer?v=2")).toBe(original)
    expect(rendered.container.querySelectorAll("img")).toHaveLength(1)

    let finish!: () => void
    const pending = new Promise<void>((resolve) => { finish = resolve })
    setImageMetrics(original, () => pending)
    fireEvent.load(original)
    expect(original.isConnected).toBe(true)
    await act(async () => { finish(); await pending })
    expect(sourceImage(rendered.container, "/peer?v=2")).toBe(original)

    expect(original).toHaveAttribute("data-remote-image-state", "ready")
    expect(original).toHaveAttribute("alt", "Peer")
    expect(rendered.getAllByRole("img", { name: "Peer" })).toHaveLength(1)
    expect(rendered.container.querySelectorAll("img")).toHaveLength(1)
  })

  it("keeps one node for static failure and exact-source online retry while fencing the prior decode", async () => {
    const rendered = render(identityElement("/peer?v=1"))
    const original = sourceImage(rendered.container, "/peer?v=1")
    await makeReady(original)
    rendered.rerender(identityElement("/peer?v=2&size=40"))
    const current = sourceImage(rendered.container, "/peer?v=2&size=40")
    expect(current).toBe(original)
    let finish!: () => void
    const pending = new Promise<void>((resolve) => { finish = resolve })
    setImageMetrics(current, () => pending)
    fireEvent.load(current)
    fireEvent.error(current)
    expect(original.isConnected).toBe(true)

    expect(original).toHaveAttribute("data-remote-image-state", "error")

    fireEvent(window, new Event("online"))
    const retried = sourceImage(rendered.container, "/peer?v=2&size=40")
    expect(retried).toBe(original)
    expect(original.isConnected).toBe(true)
    await act(async () => { finish(); await pending })
    expect(retried).toHaveAttribute("data-remote-image-state", "pending")
    await makeReady(retried)
    expect(original.isConnected).toBe(true)

    expect(rendered.container.querySelectorAll("img")).toHaveLength(1)
  })

  it("keeps A's node when A is requested again and rejects B's late success", async () => {
    const rendered = render(identityElement("/a.png"))
    const original = sourceImage(rendered.container, "/a.png")
    await makeReady(original)
    rendered.rerender(identityElement("/b.png"))
    expect(sourceImage(rendered.container, "/b.png")).toBe(original)
    let finish!: () => void
    const pending = new Promise<void>((resolve) => { finish = resolve })
    setImageMetrics(original, () => pending)
    fireEvent.load(original)
    rendered.rerender(identityElement("/a.png"))
    expect(sourceImage(rendered.container, "/a.png")).toBe(original)
    await act(async () => { finish(); await pending })
    expect(sourceImage(rendered.container, "/a.png")).toBe(original)
    expect(original).toHaveAttribute("data-remote-image-state", "pending")

    await makeReady(original)
    expect(original).toHaveAttribute("data-remote-image-state", "ready")
    expect(rendered.container.querySelectorAll("img")).toHaveLength(1)
  })

  it("fences B's obsolete decode on the same node until C succeeds", async () => {
    const rendered = render(identityElement("/a.png"))
    const original = sourceImage(rendered.container, "/a.png")
    await makeReady(original)
    rendered.rerender(identityElement("/b.png"))
    let finish!: () => void
    const pending = new Promise<void>((resolve) => { finish = resolve })
    const obsolete = sourceImage(rendered.container, "/b.png")
    setImageMetrics(obsolete, () => pending)
    fireEvent.load(obsolete)
    rendered.rerender(identityElement("/c.png"))
    expect(original.isConnected).toBe(true)
    expect(obsolete).toBe(original)
    await act(async () => { finish(); await pending })

    expect(sourceImage(rendered.container, "/c.png")).toHaveAttribute("data-remote-image-state", "pending")
    await makeReady(sourceImage(rendered.container, "/c.png"))
    expect(rendered.container.querySelectorAll("img")).toHaveLength(1)
    expect(original.isConnected).toBe(true)
  })

  it("does not publish the previous native currentSrc as readiness for the new source", async () => {
    const rendered = render(identityElement("/a.png"))
    const original = sourceImage(rendered.container, "/a.png")
    await makeReady(original)
    const decode = vi.fn(async () => {})
    setImageMetrics(original, decode)
    Object.defineProperties(original, {
      complete: { configurable: true, value: true },
      currentSrc: { configurable: true, value: new URL("/a.png", window.location.href).href },
    })
    rendered.rerender(identityElement("/b.png"))
    expect(sourceImage(rendered.container, "/b.png")).toBe(original)
    expect(original).toHaveAttribute("data-remote-image-state", "pending")
    fireEvent.load(original)
    await act(async () => { await Promise.resolve() })
    expect(decode).not.toHaveBeenCalled()
    expect(original).toHaveAttribute("data-remote-image-state", "pending")

    Object.defineProperty(original, "currentSrc", { configurable: true, value: original.src })
    fireEvent.load(original)
    await act(async () => { await Promise.resolve() })
    expect(original).toHaveAttribute("data-remote-image-state", "ready")
  })

  it("retires the host for a different identity even when the source is identical", async () => {
    const rendered = render(identityElement("/same.png", "person-a"))
    const original = sourceImage(rendered.container, "/same.png")
    await makeReady(original)
    rendered.rerender(identityElement("/same.png", "person-b"))
    const current = sourceImage(rendered.container, "/same.png")
    expect(current).not.toBe(original)
    expect(original.isConnected).toBe(false)
    expect(current).toHaveAttribute("data-remote-image-state", "pending")
  })

  it("keeps sources isolated when no stable identity is supplied", async () => {
    const element = (src: string) => React.createElement(RemoteIdentityImage, { src, alt: "Unknown" })
    const rendered = render(element("/one.png"))
    const original = sourceImage(rendered.container, "/one.png")
    await makeReady(original)
    rendered.rerender(element("/two.png"))
    expect(original.isConnected).toBe(false)
    expect(sourceImage(rendered.container, "/two.png")).toHaveAttribute("data-remote-image-state", "pending")
  })

  it("retires retained pixels when entering a share preparation tree", async () => {
    const element = (preparing: boolean, src: string) => React.createElement(ShareImagePreparationContext, { value: preparing }, identityElement(src))
    const rendered = render(element(false, "/a.png"))
    const original = sourceImage(rendered.container, "/a.png")
    await makeReady(original)
    rendered.rerender(element(false, "/b.png"))
    rendered.rerender(element(true, "/b.png"))
    expect(original.isConnected).toBe(false)
    const images = [...rendered.container.querySelectorAll("img")]
    expect(images).toHaveLength(1)
    expect(images[0]).toHaveAttribute("data-share-image-src", "/b.png")
    expect(images[0]).not.toHaveAttribute("src")
  })

  it.each([
    { name: "agent", element: (src: string, id: string) => React.createElement(AgentAvatar, { avatarUrl: src, seed: id, name: "Bot" }) },
    { name: "animated", element: (src: string, id: string) => React.createElement(AnimatedAvatar, { avatarUrl: src, seed: id, isHovered: false }) },
    { name: "server", element: (src: string, id: string) => React.createElement(ServerIcon, { icon: src, id, name: "Server", initial: "S" }) },
  ])("wires the existing $name id to the common retention and retirement boundary", async ({ element }) => {
    const rendered = render(element("/a.png", "one"))
    const original = sourceImage(rendered.container, "/a.png")
    await makeReady(original)
    rendered.rerender(element("/b.png", "one"))
    expect(original.isConnected).toBe(true)

    rendered.rerender(element("/b.png", "two"))
    expect(original.isConnected).toBe(false)
    expect(rendered.container.querySelectorAll("img")).toHaveLength(1)
  })

  it("keeps remote URLs inert while rendering a share preparation tree", () => {
    const rendered = render(React.createElement(ShareImagePreparationContext, { value: true },
      React.createElement(RemoteIdentityImage, { src: "/avatar.png", alt: "Ada" }),
      React.createElement(RemoteContentImage, { src: "/attachment.png", alt: "Photo" }),
      React.createElement(RemoteMarkdownImage, { src: "/markdown.png", alt: "Diagram" }),
    ))
    const images = [...rendered.container.querySelectorAll("img")]
    expect(images).toHaveLength(3)
    expect(images.map((image) => image.getAttribute("data-share-image-src")))
      .toEqual(["/avatar.png", "/attachment.png", "/markdown.png"])
    expect(images.every((image) => !image.hasAttribute("src"))).toBe(true)
  })

  it("reports an identity failure without substituting an icon", () => {
    const rendered = render(React.createElement(
      "span",
      { className: "relative block size-10" },
      React.createElement(RemoteIdentityImage, {
        src: "/avatar.png",
        alt: "Ada",
        placeholderClassName: "rounded-full",
      }),
    ))
    fireEvent.error(rendered.container.querySelector('[data-remote-image-kind="identity"]')!)

    const image = rendered.container.querySelector('[data-remote-image-kind="identity"]')!
    expect(image).toHaveAttribute("src", "/avatar.png")
    expect(image).toHaveAttribute("data-remote-image-state", "error")
    const placeholder = rendered.container.querySelector('[data-remote-image-placeholder="identity"]')!
    expect(placeholder).toHaveAttribute("data-remote-image-state", "error")
    expect(placeholder).not.toHaveAttribute("data-avatar-photo-placeholder")
    expect(placeholder).not.toHaveAttribute("data-slot")

    expect(rendered.container.querySelectorAll("svg")).toHaveLength(0)
  })

  it("recovers an offline identity image on online with the exact URL and fences its old decode", async () => {
    let finishOldDecode!: () => void
    const oldDecode = new Promise<void>((resolve) => { finishOldDecode = resolve })
    const rendered = render(React.createElement(RemoteIdentityImage, { src: "/avatar/peer?v=3", alt: "Peer", profilePhoto: true }))
    const identity = () => rendered.container.querySelector<HTMLImageElement>('[data-remote-image-kind="identity"]')!
    const original = identity()
    setImageMetrics(original, () => oldDecode)
    fireEvent.load(original)
    fireEvent.error(original)
    expect(original).toHaveAttribute("data-avatar-photo-state", "failed")

    fireEvent(window, new Event("online"))
    const retried = identity()
    expect(retried).toBe(original)
    expect(retried).toHaveAttribute("src", "/avatar/peer?v=3")
    expect(retried).toHaveAttribute("data-avatar-photo-state", "pending")
    await act(async () => { finishOldDecode(); await oldDecode })
    expect(retried).toHaveAttribute("data-avatar-photo-state", "pending")

    const decode = vi.fn(async () => {})
    setImageMetrics(retried, decode)
    fireEvent.load(retried)
    await act(async () => { await Promise.resolve() })
    expect(decode).toHaveBeenCalledOnce()
    expect(retried).toHaveAttribute("data-avatar-photo-state", "ready")
    expect(retried.naturalWidth).toBeGreaterThan(0)
    fireEvent(window, new Event("online"))
    expect(identity()).toBe(retried)
  })

  it("restarts a pending identity attempt on online and removes its listener on exit", () => {
    const added = vi.spyOn(window, "addEventListener")
    const removed = vi.spyOn(window, "removeEventListener")
    try {
      const rendered = render(React.createElement(RemoteIdentityImage, { src: "/avatar/peer?v=3", alt: "Peer" }))
      const original = rendered.container.querySelector<HTMLImageElement>("img")!
      fireEvent(window, new Event("online"))
      const retried = rendered.container.querySelector<HTMLImageElement>("img")!
      expect(retried).toBe(original)
      expect(retried).toHaveAttribute("src", "/avatar/peer?v=3")
      expect(retried).toHaveAttribute("data-remote-image-state", "pending")
      const online = added.mock.calls.find(([name]) => name === "online")![1]
      rendered.unmount()
      expect(removed).toHaveBeenCalledWith("online", online)
      fireEvent(window, new Event("online"))
      expect(rendered.container).toBeEmptyDOMElement()
    } finally { added.mockRestore(); removed.mockRestore() }
  })

  it("retries content with the exact URL and fences callbacks from the old attempt", async () => {
    let resolveOldDecode!: () => void
    const oldDecode = new Promise<void>((resolve) => { resolveOldDecode = resolve })
    const rendered = render(React.createElement(RemoteContentImage, {
      src: "https://cdn.example.com/photo.png?size=2",
      alt: "Photo",
      loading: "eager",
      frameStyle: { width: 320, aspectRatio: "8/5" },
    }))
    const oldImage = contentImage(rendered.container)
    setImageMetrics(oldImage, () => oldDecode)
    fireEvent.load(oldImage)
    fireEvent.error(oldImage)
    const retry = screen.getByRole("button", { name: "Retry" })

    fireEvent.click(retry)
    const retried = contentImage(rendered.container)
    expect(retried).toHaveAttribute("src", "https://cdn.example.com/photo.png?size=2")
    expect(retried).toHaveAttribute("data-remote-image-state", "pending")

    await act(async () => {
      resolveOldDecode()
      await oldDecode
    })
    expect(contentImage(rendered.container)).toHaveAttribute("data-remote-image-state", "pending")

    setImageMetrics(retried)
    fireEvent.load(retried)
    await act(async () => { await Promise.resolve() })
    expect(contentImage(rendered.container)).toHaveAttribute("data-remote-image-state", "ready")
  })

  it.each([
    { name: "identity", element: () => React.createElement(RemoteIdentityImage, { src: "/slow-avatar.png", alt: "Avatar" }) },
    { name: "eager content", element: () => React.createElement(RemoteContentImage, { src: "/slow-eager.png", alt: "Eager", loading: "eager" }) },
    { name: "lazy content", element: () => React.createElement(RemoteContentImage, { src: "/slow-lazy.png", alt: "Lazy", loading: "lazy" }) },
    { name: "Markdown", element: () => React.createElement(RemoteMarkdownImage, { src: "/slow-markdown.png", alt: "Markdown" }) },
  ])("keeps $name pending until its late decoded success", async ({ element }) => {
    vi.useFakeTimers()
    let finishDecode!: () => void
    const decode = new Promise<void>((resolve) => { finishDecode = resolve })
    const owner = createApplicationOwner("slow-image-viewer")
    try {
      const rendered = render(React.createElement(ApplicationOwnerProvider, { owner }, element()))
      const image = rendered.container.querySelector<HTMLImageElement>("img")!
      await act(async () => vi.advanceTimersByTime(30_000))
      expect(image).toHaveAttribute("data-remote-image-state", "pending")

      expect(rendered.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument()

      setImageMetrics(image, () => decode)
      fireEvent.load(image)
      await act(async () => vi.advanceTimersByTime(30_000))
      expect(image).toHaveAttribute("data-remote-image-state", "pending")
      await act(async () => { finishDecode(); await decode })
      expect(image).toHaveAttribute("data-remote-image-state", "ready")

      rendered.unmount()
    } finally { owner.queryClient.clear() }
  })

  it("keeps lazy loading native while a real decode failure remains retryable", async () => {
    const rendered = render(React.createElement(RemoteContentImage, { src: "/decode.png", alt: "Photo", loading: "lazy" }))
    const image = contentImage(rendered.container)
    expect(image).toHaveAttribute("loading", "lazy")
    setImageMetrics(image, () => Promise.reject(new Error("decode failed")))
    fireEvent.load(image)
    await act(async () => { await Promise.resolve() })
    expect(image).toHaveAttribute("data-remote-image-state", "error")
    fireEvent.click(rendered.getByRole("button", { name: "Retry" }))
    expect(contentImage(rendered.container)).toHaveAttribute("src", "/decode.png")
    expect(contentImage(rendered.container)).toHaveAttribute("data-remote-image-state", "pending")
  })

  it("ignores a late decoded success after the source changes", async () => {
    let finishOldDecode!: () => void
    const oldDecode = new Promise<void>((resolve) => { finishOldDecode = resolve })
    const element = (src: string) => React.createElement(RemoteContentImage, { src, alt: "Photo" })
    const rendered = render(element("/old.png"))
    const oldImage = contentImage(rendered.container)
    setImageMetrics(oldImage, () => oldDecode)
    fireEvent.load(oldImage)
    rendered.rerender(element("/new.png"))
    await act(async () => { finishOldDecode(); await oldDecode })
    const current = contentImage(rendered.container)
    expect(current).toHaveAttribute("src", "/new.png")
    expect(current).toHaveAttribute("data-remote-image-state", "pending")
    setImageMetrics(current)
    fireEvent.load(current)
    await act(async () => { await Promise.resolve() })
    expect(current).toHaveAttribute("data-remote-image-state", "ready")
  })

  it("rejects a decoded image without natural pixels", async () => {
    const rendered = render(React.createElement(RemoteContentImage, {
      src: "/empty.png",
      alt: "Empty image",
      loading: "eager",
      frameStyle: { width: 300, aspectRatio: "4/3" },
    }))

    const image = contentImage(rendered.container)
    setImageMetrics(image, () => Promise.resolve(), 0, 0)
    fireEvent.load(image)
    await act(async () => { await Promise.resolve() })

    expect(contentImage(rendered.container)).toHaveAttribute("src", "/empty.png")
    expect(contentImage(rendered.container)).toHaveAttribute("data-remote-image-state", "error")
  })

  it("resets to pending when the source changes", () => {
    const image = (src: string) => React.createElement(RemoteContentImage, {
      src,
      alt: "Photo",
      loading: "eager",
      frameStyle: { width: 300, aspectRatio: "4/3" },
    })
    const rendered = render(image("/first.png"))
    fireEvent.error(contentImage(rendered.container))
    expect(contentImage(rendered.container)).toHaveAttribute("data-remote-image-state", "error")

    rendered.rerender(image("/second.png"))
    expect(contentImage(rendered.container)).toHaveAttribute("src", "/second.png")
    expect(contentImage(rendered.container)).toHaveAttribute("data-remote-image-state", "pending")
  })

  it("keeps Markdown image geometry and retries the exact source", () => {
    const rendered = render(React.createElement(RemoteMarkdownImage, {
      src: "https://cdn.example.com/diagram.png?version=2",
      alt: "Architecture diagram",
      width: "800",
      height: "400",
    }))

    const wrapper = rendered.container.querySelector<HTMLElement>('[data-streamdown="image-wrapper"]')!
    expect(wrapper.style.aspectRatio).toBe("800/400")
    const image = rendered.container.querySelector<HTMLImageElement>('[data-streamdown="image"]')!
    expect(image).toHaveAttribute("src", "https://cdn.example.com/diagram.png?version=2")
    expect(image).toHaveAttribute("alt", "Architecture diagram")
    expect(image).toHaveAttribute("loading", "lazy")
    expect(image).toHaveAttribute("width", "800")
    expect(image).toHaveAttribute("height", "400")
    expect(image).toHaveAttribute("data-remote-image-state", "pending")

    fireEvent.error(image)
    const retry = screen.getByRole("button", { name: "Retry" })

    fireEvent.click(retry)

    expect(rendered.container.querySelector('[data-streamdown="image"]'))
      .toHaveAttribute("src", "https://cdn.example.com/diagram.png?version=2")
    expect(rendered.container.querySelector('[data-streamdown="image"]'))
      .toHaveAttribute("data-remote-image-state", "pending")
    expect(wrapper.style.aspectRatio).toBe("800/400")
  })

  it("reserves a safe frame for Markdown images without dimensions", () => {
    const rendered = render(React.createElement(RemoteMarkdownImage, {
      src: "/legacy.png",
      alt: "Legacy image",
    }))

    const wrapper = rendered.container.querySelector<HTMLElement>('[data-streamdown="image-wrapper"]')!
    expect(wrapper.style.aspectRatio).toBe("4/3")
    expect(rendered.container.querySelector('[data-streamdown="image"]')).not.toHaveAttribute("width")
  })
})

it("retries an icon-only attachment failure without explanatory text", async () => {
  const view = renderCommunity(React.createElement(RemoteContentImage, {
    src: "/attachment.png", alt: "Attachment",
    errorLabel: React.createElement(ImageOff, { role: "img", "aria-label": "Image unavailable" }),
  }))
  fireEvent.error(contentImage(view.container))
  expect(view.getByRole("img", { name: "Image unavailable" })).toBeInTheDocument()
  expect(view.getByRole("status").textContent).toBe("Retry")
  fireEvent.click(view.getByRole("button", { name: "Retry" }))
  const retried = contentImage(view.container)
  expect(retried).toHaveAttribute("src", "/attachment.png")
  setImageMetrics(retried)
  await act(async () => { fireEvent.load(retried); await Promise.resolve() })
  expect(retried).toHaveAttribute("data-remote-image-state", "ready")
  expect(view.queryByRole("status")).toBeNull()
})

it("defaults decoding to async on RemoteContentImage and RemoteIdentityImage", () => {
  const contentView = renderCommunity(React.createElement(RemoteContentImage, {
    src: "/photo.png",
    alt: "Photo",
  }))
  expect(contentImage(contentView.container)).toHaveAttribute("decoding", "async")
  contentView.unmount()

  const identityView = renderCommunity(React.createElement(RemoteIdentityImage, {
    src: "/avatar.png",
    alt: "Avatar",
  }))
  const identityImg = identityView.container.querySelector("img")!
  expect(identityImg).toHaveAttribute("decoding", "async")
  identityView.unmount()
})

it("sets sync decoding and eager loading on byte-backed share-card images without overriding live defaults", () => {
  const avatarDataUrl = "data:image/png;base64,iVBORw0KGgo="
  const markdownDataUrl = "data:image/png;base64,AQID"
  const resolved = new Map<string, string | null>([
    ["identity:/avatar/share.png", avatarDataUrl],
    ["content:/markdown/share.png", markdownDataUrl],
  ])

  const identityView = renderCommunity(React.createElement(
    ShareImageResolvedAssetsContext,
    { value: resolved },
    React.createElement(RemoteIdentityImage, {
      src: "/avatar/share.png",
      alt: "Share Avatar",
      profilePhoto: true,
    }),
  ))
  const identityImg = identityView.container.querySelector<HTMLImageElement>('img[data-share-byte-backed="true"]')!
  expect(identityImg).toBeTruthy()
  expect(identityImg).toHaveAttribute("decoding", "sync")
  expect(identityImg).toHaveAttribute("loading", "eager")
  identityView.unmount()

  const markdownView = renderCommunity(React.createElement(
    ShareImageResolvedAssetsContext,
    { value: resolved },
    React.createElement(RemoteMarkdownImage, {
      src: "/markdown/share.png",
      alt: "Share Diagram",
      decoding: "async",
      loading: "lazy",
    }),
  ))
  const markdownImg = markdownView.container.querySelector<HTMLImageElement>('img[data-share-byte-backed="true"]')!
  expect(markdownImg).toBeTruthy()
  expect(markdownImg).toHaveAttribute("decoding", "sync")
  expect(markdownImg).toHaveAttribute("loading", "eager")
  markdownView.unmount()
})

it("keeps the same ready img DOM node mounted when toggling onActivate (selection mode)", async () => {
  const onActivate = vi.fn()
  const rendered = renderCommunity(React.createElement(RemoteContentImage, {
    src: "/selection-stable.png",
    alt: "Stable photo",
    onActivate,
  }))
  const original = contentImage(rendered.container)
  setImageMetrics(original)
  fireEvent.load(original)
  await act(async () => { await Promise.resolve() })
  expect(original).toHaveAttribute("data-remote-image-state", "ready")

  const button = rendered.getByRole("button", { name: "Open Stable photo" })
  fireEvent.click(button)
  expect(onActivate).toHaveBeenCalledTimes(1)

  rendered.rerender(React.createElement(RemoteContentImage, {
    src: "/selection-stable.png",
    alt: "Stable photo",
    onActivate: undefined,
  }))
  expect(contentImage(rendered.container)).toBe(original)
  expect(original.isConnected).toBe(true)
  expect(original).toHaveAttribute("data-remote-image-state", "ready")
  expect(rendered.queryByRole("button", { name: "Open Stable photo" })).toBeNull()

  rendered.rerender(React.createElement(RemoteContentImage, {
    src: "/selection-stable.png",
    alt: "Stable photo",
    onActivate,
  }))
  expect(contentImage(rendered.container)).toBe(original)
  expect(original).toHaveAttribute("data-remote-image-state", "ready")
  fireEvent.click(rendered.getByRole("button", { name: "Open Stable photo" }))
  expect(onActivate).toHaveBeenCalledTimes(2)
})

it("renders an inline static fallback chip without an img when a share markdown image fails resolution", () => {
  const resolved = new Map<string, string | null>([["content:https://blocked.example/badge.svg", null]])
  const rendered = renderCommunity(React.createElement(
    ShareImageResolvedAssetsContext,
    { value: resolved },
    React.createElement(RemoteMarkdownImage, {
      src: "https://blocked.example/badge.svg",
      alt: "Build status",
    }),
  ))
  expect(rendered.container.querySelector("img")).toBeNull()
  const chip = rendered.container.querySelector('[data-share-image-fallback="unavailable"]')!
  expect(chip).toBeInTheDocument()
  expect(chip).toHaveTextContent("Build status")

  try {
    for (const locale of ["en", "zh-CN"] as const) {
      setLocale(locale, { reload: false })
      const hostless = render(React.createElement(
        ShareImageResolvedAssetsContext,
        { value: new Map<string, string | null>([["data:image/png;base64,AAA", null]]) },
        React.createElement(RemoteMarkdownImage, { src: "data:image/png;base64,AAA", alt: "" }),
      ))
      const fallbackChip = hostless.container.querySelector('[data-share-image-fallback="unavailable"]')!
      expect(fallbackChip).toHaveTextContent(community_messages_share_external_image())
      hostless.unmount()
    }
  } finally {
    setLocale("en", { reload: false })
  }
})

it("guards live and byte-backed RemoteIdentityImage nodes against drag, callout, and pointer interception", () => {
  const liveView = renderCommunity(React.createElement(RemoteIdentityImage, {
    src: "/avatar/live.png",
    alt: "Live Avatar",
    profilePhoto: true,
  }))
  const liveImg = liveView.container.querySelector<HTMLImageElement>('[data-remote-image-kind="identity"]')!
  const placeholder = liveView.container.querySelector<HTMLElement>('[data-remote-image-placeholder="identity"]')!
  expect(liveImg).toHaveAttribute("draggable", "false")
  expect(liveImg.className).toContain("pointer-events-none")
  expect(liveImg.className).toContain("select-none")
  expect(liveImg.className).toContain("[-webkit-user-drag:none]")
  expect(liveImg.className).toContain("[-webkit-touch-callout:none]")
  expect(placeholder.className).toContain("pointer-events-none")
  expect(placeholder.className).toContain("select-none")
  liveView.unmount()

  const resolved = new Map<string, string | null>([["identity:/avatar/share.png", "data:image/png;base64,AA=="]])
  const shareView = renderCommunity(React.createElement(
    ShareImageResolvedAssetsContext,
    { value: resolved },
    React.createElement(RemoteIdentityImage, {
      src: "/avatar/share.png",
      alt: "Share Avatar",
      profilePhoto: true,
    }),
  ))
  const shareImg = shareView.container.querySelector<HTMLImageElement>('[data-remote-image-kind="identity"]')!
  expect(shareImg).toHaveAttribute("data-share-byte-backed", "true")
  expect(shareImg).toHaveAttribute("src", "data:image/png;base64,AA==")
  expect(shareImg).toHaveAttribute("draggable", "false")
  expect(shareImg.className).toContain("pointer-events-none")
  expect(shareImg.className).toContain("select-none")
  expect(shareImg.className).toContain("[-webkit-user-drag:none]")
  expect(shareImg.className).toContain("[-webkit-touch-callout:none]")
  shareView.unmount()
})

it("applies a 150ms reduced-motion-safe opacity fade on RemoteContentImage while keeping RemoteIdentityImage transition-none", () => {
  const contentView = renderCommunity(React.createElement(RemoteContentImage, {
    src: "/fade-photo.png",
    alt: "Fade photo",
  }))
  const contentImg = contentImage(contentView.container)
  expect(contentImg.className).toContain("transition-opacity")
  expect(contentImg.className).toContain("duration-150")
  expect(contentImg.className).toContain("motion-reduce:transition-none")
  contentView.unmount()

  const identityView = renderCommunity(React.createElement(RemoteIdentityImage, {
    src: "/no-fade-avatar.png",
    alt: "Avatar",
  }))
  const identityImg = identityView.container.querySelector<HTMLImageElement>('[data-remote-image-kind="identity"]')!
  expect(identityImg.className).toContain("transition-none")
  identityView.unmount()
})

it("renders RemoteIdentityImage beamFallback as a block-level flex wrapper without inline-strut clipping", () => {
  const resolved = new Map<string, string | null>([["identity:/avatar/missing.png", null]])
  const view = renderCommunity(React.createElement(
    ShareImageResolvedAssetsContext,
    { value: resolved },
    React.createElement(RemoteIdentityImage, {
      src: "/avatar/missing.png",
      identityKey: "profile:user_small",
      alt: "Small User",
      className: "rounded-full",
      profilePhoto: true,
    }),
  ))
  const fallback = view.container.querySelector<HTMLElement>('[data-share-identity-fallback="beam"]')!
  const tokens = fallback.className.split(/\s+/)
  expect(tokens).toContain("flex")
  expect(tokens).not.toContain("inline-flex")
  expect(tokens).toContain("size-full")
  expect(tokens).toContain("overflow-hidden")
  expect(tokens).toContain("[&>svg]:block")
  expect(tokens).toContain("[&>svg]:size-full")
  expect(fallback.querySelector("svg")).not.toBeNull()
  view.unmount()
})

describe("sent-image transition continuity (Stage 1 & Stage 2)", () => {
  it("skips skeleton and opacity-0 flash on initial local blob mount and cached img.complete mount", async () => {
    const onReady = vi.fn()
    const blobView = renderCommunity(React.createElement(RemoteContentImage, {
      src: "blob:https://alook.test/local-draft",
      alt: "Draft photo",
      onReady,
    }))
    const blobImg = contentImage(blobView.container)
    expect(blobView.container.querySelector("[data-remote-image-placeholder]")).toBeNull()
    expect(blobImg.className).toContain("opacity-100")
    expect(blobImg.className).not.toContain("opacity-0")
    expect(blobImg.className).toContain("transition-none")

    setImageMetrics(blobImg)
    fireEvent.load(blobImg)
    await act(async () => { await Promise.resolve() })
    expect(blobImg).toHaveAttribute("data-remote-image-state", "ready")
    expect(blobImg.className).toContain("opacity-100")
    expect(onReady).toHaveBeenCalledWith(blobImg)
    blobView.unmount()

    vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(true)
    vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(120)
    vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(90)
    const cachedView = renderCommunity(React.createElement(RemoteContentImage, {
      src: "/cached-sync.png",
      alt: "Cached photo",
    }))
    const cachedImg = contentImage(cachedView.container)
    expect(cachedView.container.querySelector("[data-remote-image-placeholder]")).toBeNull()
    expect(cachedImg).toHaveAttribute("data-remote-image-state", "ready")
    expect(cachedImg.className).toContain("opacity-100")
    expect(cachedImg.className).toContain("transition-none")
    cachedView.unmount()
  })

  it("keeps the frame mounted and retains the blob underlay until replacement decode finishes, deferring revokeObjectURL", async () => {
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})
    const blobUrl = "blob:https://alook.test/handoff-1"
    const serverUrl = "/api/community/attachments/att-1?thumb=1"
    const view = renderCommunity(React.createElement(RemoteContentImage, {
      src: blobUrl,
      alt: "Uploaded photo",
    }))
    const frame = view.container.querySelector<HTMLElement>("[data-remote-image-frame]")!
    const initialImg = contentImage(view.container)
    expect(view.container.querySelector("[data-remote-image-placeholder]")).toBeNull()
    expect(initialImg.className).toContain("opacity-100")

    // Transition to server URL even before blob onLoad fires (fast upload)
    view.rerender(React.createElement(RemoteContentImage, {
      src: serverUrl,
      alt: "Uploaded photo",
    }))
    expect(view.container.querySelector<HTMLElement>("[data-remote-image-frame]")).toBe(frame)
    expect(frame.isConnected).toBe(true)
    expect(view.container.querySelector("[data-remote-image-placeholder]")).toBeNull()

    const underlay = view.container.querySelector<HTMLImageElement>("[data-remote-image-retained]")!
    expect(underlay).not.toBeNull()
    expect(underlay).toHaveAttribute("src", blobUrl)
    expect(underlay).toHaveAttribute("aria-hidden", "true")
    expect(underlay.className).toContain("opacity-100")

    const active = contentImage(view.container)
    expect(active).toHaveAttribute("src", serverUrl)
    expect(active).toHaveAttribute("loading", "eager")
    expect(active).toHaveAttribute("data-remote-image-state", "pending")
    expect(active.className).toContain("transition-none")

    // Simulate postAck/wsMessage scheduling revoke while replacement decode is still pending
    let finishDecode!: () => void
    const pendingDecode = new Promise<void>((resolve) => { finishDecode = resolve })
    setImageMetrics(active, () => pendingDecode)
    fireEvent.load(active)
    scheduleBlobUrlRevoke(blobUrl)
    expect(revoke).not.toHaveBeenCalled()

    await act(async () => { finishDecode(); await pendingDecode })

    expect(view.container.querySelector<HTMLElement>("[data-remote-image-frame]")).toBe(frame)
    expect(view.container.querySelector("[data-remote-image-retained]")).toBeNull()
    expect(view.container.querySelector("[data-remote-image-placeholder]")).toBeNull()
    expect(active).toHaveAttribute("data-remote-image-state", "ready")
    expect(active.className).toContain("opacity-100")
    expect(active.className).toContain("transition-none")
    expect(revoke).toHaveBeenCalledTimes(1)
    expect(revoke).toHaveBeenCalledWith(blobUrl)
    view.unmount()
  })

  it("flushes a deferred blob revoke on unmount if handoff never finishes", () => {
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})
    const blobUrl = "blob:https://alook.test/unmount-before-handoff"
    const view = renderCommunity(React.createElement(RemoteContentImage, {
      src: blobUrl,
      alt: "Abandoned draft",
    }))
    view.rerender(React.createElement(RemoteContentImage, {
      src: "/api/community/attachments/slow-server-url",
      alt: "Abandoned draft",
    }))
    scheduleBlobUrlRevoke(blobUrl)
    expect(revoke).not.toHaveBeenCalled()

    view.unmount()
    expect(revoke).toHaveBeenCalledTimes(1)
    expect(revoke).toHaveBeenCalledWith(blobUrl)
  })

  it("paints previously loaded content and Markdown images eagerly without skeleton on remount, and evicts on error", async () => {
    const finishImageLoad = async (image: HTMLImageElement) => {
      setImageMetrics(image)
      fireEvent.load(image)
      await act(async () => { await Promise.resolve() })
    }
    const contentUrl = "/api/community/attachments/resize-photo-1?thumb=1"
    const markdownUrl = "https://cdn.example/resize-doc-1.png"

    // First mount: cold load shows skeleton, lazy loading, and hidden image until ready.
    const firstContent = renderCommunity(React.createElement(RemoteContentImage, {
      src: contentUrl,
      alt: "Photo",
      loading: "lazy",
    }))
    const firstContentImg = contentImage(firstContent.container)
    expect(firstContent.container.querySelector("[data-remote-image-placeholder]")).not.toBeNull()
    expect(firstContentImg).toHaveAttribute("loading", "lazy")
    expect(firstContentImg.className).toContain("opacity-0")
    await finishImageLoad(firstContentImg)
    firstContent.unmount()

    const firstMarkdown = renderCommunity(React.createElement(RemoteMarkdownImage, {
      src: markdownUrl,
      alt: "Doc image",
    }))
    const firstMarkdownImg = contentImage(firstMarkdown.container)
    expect(firstMarkdown.container.querySelector("[data-remote-image-placeholder]")).not.toBeNull()
    expect(firstMarkdownImg).toHaveAttribute("loading", "lazy")
    expect(firstMarkdownImg.className).toContain("opacity-0")
    await finishImageLoad(firstMarkdownImg)
    firstMarkdown.unmount()

    // Remount with img.complete === false (Chromium lazy-remount behavior): paints eagerly with zero skeleton.
    const remountContent = renderCommunity(React.createElement(RemoteContentImage, {
      src: contentUrl,
      alt: "Photo",
      loading: "lazy",
    }))
    const remountContentImg = contentImage(remountContent.container)
    expect(remountContent.container.querySelector("[data-remote-image-placeholder]")).toBeNull()
    expect(remountContentImg).toHaveAttribute("loading", "eager")
    expect(remountContentImg.className).toContain("opacity-100")
    expect(remountContentImg.className).toContain("transition-none")

    const remountMarkdown = renderCommunity(React.createElement(RemoteMarkdownImage, {
      src: markdownUrl,
      alt: "Doc image",
    }))
    const remountMarkdownImg = contentImage(remountMarkdown.container)
    expect(remountMarkdown.container.querySelector("[data-remote-image-placeholder]")).toBeNull()
    expect(remountMarkdownImg).toHaveAttribute("loading", "eager")
    expect(remountMarkdownImg.className).toContain("opacity-100")

    // If a subsequent load fails, evict from known-loaded cache and show the error + Retry state.
    fireEvent.error(remountContentImg)
    expect(remountContentImg).toHaveAttribute("data-remote-image-state", "error")
    expect(remountContentImg.className).toContain("opacity-0")
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument()
    remountContent.unmount()
    remountMarkdown.unmount()

    // Next mount after error must show skeleton + lazy loading again (evicted from cache).
    const afterError = renderCommunity(React.createElement(RemoteContentImage, {
      src: contentUrl,
      alt: "Photo",
      loading: "lazy",
    }))
    expect(afterError.container.querySelector("[data-remote-image-placeholder]")).not.toBeNull()
    expect(contentImage(afterError.container)).toHaveAttribute("loading", "lazy")
    afterError.unmount()

    // Account cache clear resets remaining known-loaded URLs.
    clearKnownLoadedImageSources()
    const afterClear = renderCommunity(React.createElement(RemoteMarkdownImage, {
      src: markdownUrl,
      alt: "Doc image",
    }))
    expect(afterClear.container.querySelector("[data-remote-image-placeholder]")).not.toBeNull()
    expect(contentImage(afterClear.container)).toHaveAttribute("loading", "lazy")
    afterClear.unmount()
  })

  it("skips data URIs and evicts the least-recently-used URL past the 500-entry cap", async () => {
    const dataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
    const firstData = renderCommunity(React.createElement(RemoteContentImage, {
      src: dataUrl,
      alt: "Inline data",
      loading: "lazy",
    }))
    const firstDataImg = contentImage(firstData.container)
    setImageMetrics(firstDataImg)
    fireEvent.load(firstDataImg)
    await act(async () => { await Promise.resolve() })
    firstData.unmount()

    const remountData = renderCommunity(React.createElement(RemoteContentImage, {
      src: dataUrl,
      alt: "Inline data",
      loading: "lazy",
    }))
    expect(remountData.container.querySelector("[data-remote-image-placeholder]")).not.toBeNull()
    expect(contentImage(remountData.container)).toHaveAttribute("loading", "lazy")
    remountData.unmount()

    // Synchronously complete 500 unique URLs, refresh entry 0 so entry 1 becomes oldest,
    // then add entry 500 to trigger single-entry LRU eviction.
    const completeSpy = vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(true)
    const widthSpy = vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(16)
    const heightSpy = vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(16)
    const currentSrcSpy = vi.spyOn(HTMLImageElement.prototype, "currentSrc", "get").mockImplementation(function (this: HTMLImageElement) {
      return this.src
    })
    try {
      const loader = renderCommunity(React.createElement(RemoteContentImage, {
        src: "/api/community/attachments/lru-0",
        alt: "LRU",
        loading: "lazy",
      }))
      for (let i = 1; i < 500; i += 1) {
        loader.rerender(React.createElement(RemoteContentImage, {
          src: `/api/community/attachments/lru-${i}`,
          alt: "LRU",
          loading: "lazy",
        }))
      }
      // Refresh lru-0 so lru-1 is now the oldest entry, then insert the 501st URL (lru-500).
      loader.rerender(React.createElement(RemoteContentImage, {
        src: "/api/community/attachments/lru-0",
        alt: "LRU",
        loading: "lazy",
      }))
      loader.rerender(React.createElement(RemoteContentImage, {
        src: "/api/community/attachments/lru-500",
        alt: "LRU",
        loading: "lazy",
      }))
      loader.unmount()
    } finally {
      completeSpy.mockRestore()
      widthSpy.mockRestore()
      heightSpy.mockRestore()
      currentSrcSpy.mockRestore()
    }

    // lru-1 was evicted (shows skeleton + lazy), while refreshed lru-0 and newest lru-500 stay cached.
    const evictedView = renderCommunity(React.createElement(RemoteContentImage, {
      src: "/api/community/attachments/lru-1",
      alt: "Evicted",
      loading: "lazy",
    }))
    expect(evictedView.container.querySelector("[data-remote-image-placeholder]")).not.toBeNull()
    expect(contentImage(evictedView.container)).toHaveAttribute("loading", "lazy")
    evictedView.unmount()

    for (const keptUrl of ["/api/community/attachments/lru-0", "/api/community/attachments/lru-500"]) {
      const keptView = renderCommunity(React.createElement(RemoteContentImage, {
        src: keptUrl,
        alt: "Kept",
        loading: "lazy",
      }))
      expect(keptView.container.querySelector("[data-remote-image-placeholder]")).toBeNull()
      expect(contentImage(keptView.container)).toHaveAttribute("loading", "eager")
      keptView.unmount()
    }
  })

  it("serves warm media-cache hits synchronously and holds blob leases until unmount", async () => {
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})
    const blobUrl = "blob:https://alook.test/cached-warm-1"
    const readCachedObjectUrl = vi.fn(async () => blobUrl)
    const warmCache = vi.fn()
    const adapter: MediaCacheAdapter = {
      canCacheUrl: (url) => url.startsWith("/api/community/"),
      peekObjectUrl: (url) => (url === "/api/community/channels/ch_1/attachments/a_1" ? blobUrl : null),
      readCachedObjectUrl,
      warmCache,
    }
    const unregister = registerMediaCacheAdapter(adapter)
    expect(getMediaCacheAdapter()).toBe(adapter)
    try {
      const view = render(React.createElement(RemoteContentImage, {
        src: "/api/community/channels/ch_1/attachments/a_1",
        alt: "Cached photo",
        loading: "lazy",
      }))
      const img = contentImage(view.container)
      expect(img).toHaveAttribute("src", blobUrl)
      expect(img).toHaveAttribute("loading", "eager")
      expect(view.container.querySelector("[data-remote-image-placeholder]")).toBeNull()
      expect(readCachedObjectUrl).not.toHaveBeenCalled()

      setImageMetrics(img)
      fireEvent.load(img)
      await act(async () => { await Promise.resolve() })
      expect(warmCache).not.toHaveBeenCalled()

      // Evicting from the backing pool must wait until the mounted image releases its lease.
      scheduleBlobUrlRevoke(blobUrl)
      expect(revokeSpy).not.toHaveBeenCalled()

      view.unmount()
      expect(revokeSpy).toHaveBeenCalledWith(blobUrl)
    } finally {
      unregister()
      expect(getMediaCacheAdapter()).toBeNull()
    }
  })

  it("reads IDB first, loads native img on miss then warms cache, and falls back on blob error", async () => {
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})
    const blobUrl = "blob:https://alook.test/cached-async-1"
    let resolvePending!: (url: string | null) => void
    const readCachedObjectUrl = vi.fn(() => new Promise<string | null>((resolve) => {
      resolvePending = resolve
    }))
    const warmCache = vi.fn()
    const adapter: MediaCacheAdapter = {
      canCacheUrl: (url) => url.startsWith("/api/community/"),
      peekObjectUrl: () => null,
      readCachedObjectUrl,
      warmCache,
    }

    const view = render(
      React.createElement(
        MediaCacheAdapterContext,
        { value: adapter },
        React.createElement(RemoteContentImage, {
          src: "/api/community/channels/ch_1/attachments/a_2",
          alt: "Async photo",
        }),
      ),
    )
    expect(contentImage(view.container).getAttribute("src")).toBeNull()
    expect(readCachedObjectUrl).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolvePending(blobUrl)
      await Promise.resolve()
    })
    const img = contentImage(view.container)
    expect(img).toHaveAttribute("src", blobUrl)

    // Failing to decode a cached blob URL falls back cleanly to the raw network source.
    fireEvent.error(img)
    const fallbackImg = contentImage(view.container)
    expect(fallbackImg).toHaveAttribute("src", "/api/community/channels/ch_1/attachments/a_2")
    expect(fallbackImg).toHaveAttribute("data-remote-image-state", "pending")
    scheduleBlobUrlRevoke(blobUrl)
    expect(revokeSpy).toHaveBeenCalledWith(blobUrl)

    // Native img load after fallback warms the persistent media cache in the background.
    setImageMetrics(fallbackImg)
    fireEvent.load(fallbackImg)
    await act(async () => { await Promise.resolve() })
    expect(warmCache).toHaveBeenCalledWith("/api/community/channels/ch_1/attachments/a_2")

    // Cold IDB miss falls back to raw source and retry re-checks IDB cleanly.
    view.rerender(
      React.createElement(
        MediaCacheAdapterContext,
        { value: adapter },
        React.createElement(RemoteContentImage, {
          src: "/api/community/channels/ch_1/attachments/a_3",
          alt: "Cold miss",
        }),
      ),
    )
    await act(async () => {
      resolvePending(null)
      await Promise.resolve()
    })
    const coldImg = contentImage(view.container)
    expect(coldImg).toHaveAttribute("src", "/api/community/channels/ch_1/attachments/a_3")
    fireEvent.error(coldImg)
    expect(contentImage(view.container)).toHaveAttribute("data-remote-image-state", "error")
    readCachedObjectUrl.mockRejectedValueOnce(new Error("idb unavailable"))
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    await act(async () => { await Promise.resolve() })
    expect(readCachedObjectUrl).toHaveBeenCalledTimes(3)
    expect(contentImage(view.container)).toHaveAttribute("src", "/api/community/channels/ch_1/attachments/a_3")
    view.unmount()
  })

  it("bypasses non-cacheable URLs and recovers cleanly when Activity hides during async resolve", async () => {
    let warmUrl: string | null = null
    let resolveFirst!: (url: string | null) => void
    const readCachedObjectUrl = vi.fn(() => new Promise<string | null>((resolve) => {
      resolveFirst = resolve
    }))
    const warmCache = vi.fn()
    const adapter: MediaCacheAdapter = {
      canCacheUrl: (url) => url.startsWith("/api/community/"),
      peekObjectUrl: () => warmUrl,
      readCachedObjectUrl,
      warmCache,
    }
    const unregister = registerMediaCacheAdapter(adapter)
    try {
      const nonCacheable = render(React.createElement(RemoteIdentityImage, {
        src: "/external-plain.png",
        alt: "Plain",
      }))
      expect(nonCacheable.container.querySelector('img[src="/external-plain.png"]')).toBeTruthy()
      expect(readCachedObjectUrl).not.toHaveBeenCalled()
      nonCacheable.unmount()

      const ActivityHost = React.Activity as React.ComponentType<{
        mode: "visible" | "hidden"
        children?: React.ReactNode
      }>
      const tree = (mode: "visible" | "hidden") => React.createElement(
        ActivityHost,
        { mode },
        React.createElement(RemoteIdentityImage, {
          src: "/api/community/users/u_1/avatar?v=2",
          alt: "User",
        }),
      )
      const view = render(tree("visible"))
      expect(readCachedObjectUrl).toHaveBeenCalledTimes(1)
      view.rerender(tree("hidden"))
      await act(async () => {
        resolveFirst("blob:https://alook.test/stale-hidden")
        await Promise.resolve()
      })
      warmUrl = "blob:https://alook.test/warm-on-resume"
      view.rerender(tree("visible"))
      expect(view.container.querySelector('img[src="blob:https://alook.test/warm-on-resume"]')).toBeTruthy()
      view.unmount()
    } finally {
      unregister()
    }
  })
})
