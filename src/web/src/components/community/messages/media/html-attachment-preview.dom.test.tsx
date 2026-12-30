import { useState } from "react"
import { DesktopPaneContext, type DesktopPaneContent } from "@/contexts/community/desktop-pane-context"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { COMMUNITY_CONTRACT_HEADER, COMMUNITY_CONTRACT_VERSION } from "@alook/shared/community-contract"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { act, fireEvent, screen, waitFor } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { applicationKey, ApplicationOwnerProvider, createApplicationOwner, retireApplicationOwner } from "@/lib/application-owner"
import { attachmentUrl } from "@/lib/community/storage"
import { HTML_PREVIEW_SANDBOX_VERSION } from "@alook/shared/html-preview-rules"
import * as htmlPreviewPolicy from "@/lib/community/media/html-preview-policy"
import {
  clearHtmlPreviewSandboxUnavailable,
  clearKnownLoadedHtmlPreviewUrls,
  HTML_PREVIEW_SANDBOX_COOLDOWN_MS,
  isKnownLoadedHtmlPreviewUrl,
  verifyHtmlPreviewUrl,
} from "@/lib/community/media/html-preview-policy"
import { writeHtmlPreviewMemorySource } from "@/lib/community/media/html-preview-source-cache"
import { isNativeAllowedAppPath } from "@/lib/native-app-routes"
import { Message } from "../message"
import { preloadMessageBodyExtras } from "../markdown/message-body-extras-lazy"
import { preloadMessageRichBlocks } from "../message-rich-blocks-lazy"
import { MessageOverlayHostProvider } from "../message-overlay-host"
import { ThreadOpener } from "../thread-opener"
import { HtmlAttachmentPreview } from "./html-attachment-preview"
import { MessageBlockActionsContext } from "../markdown/message-block-action-bar"
import { MessageBodyView } from "../markdown/message-body-view"
import { tid } from "@/lib/community/testids"
import { fileDownloadKey } from "@/lib/file-download"
import { readHtmlPreviewMemoryHeight } from "@/lib/community/media/html-preview-height-cache"
import { buildHtmlPreviewScrollFadeMask } from "@/hooks/community/use-html-preview-viewport"
import { MESSAGE_BLOCK_EXPANDED_STORAGE_KEY } from "@/hooks/community/use-message-block-actions"
import { NATIVE_MOBILE_BACK_EVENT, useNativeMobileBack } from "@/hooks/community/use-native-mobile-back"

const opener = vi.hoisted(() => ({ message: {} }))
beforeAll(async () => {
  await Promise.all([preloadMessageRichBlocks(), preloadMessageBodyExtras()])
})
vi.mock("@/hooks/community/use-message", () => ({ useMessage: () => ({ message: opener.message, isLoading: false, isError: false }) }))
const theme = vi.hoisted(() => ({ resolvedTheme: "light" }))
vi.mock("next-themes", () => ({ useTheme: () => theme }))
const file = { id: "a1", name: "demo.html", contentType: "text/html", kind: "file" as const, url: "/api/community/channels/c1/attachments/a1", size: "100 B" }
const owners: ReturnType<typeof createApplicationOwner>[] = []
function seedPreviewToken(
  owner: ReturnType<typeof createApplicationOwner>,
  target: { id: string; url: string },
  appVersion = process.env.NEXT_PUBLIC_APP_VERSION ?? "",
  tokenAttempt = 0,
  previewUrl?: string,
  expiresAt?: string,
) {
  const versionSuffix = appVersion ? `?v=${encodeURIComponent(appVersion)}` : ""
  const resolvedUrl = previewUrl ?? `https://preview.alook.page/_att/tok_${target.id}.sig${versionSuffix}`
  owner.queryClient.setQueryData(
    applicationKey(owner, "html-preview-token", target.id, target.url, appVersion, tokenAttempt),
    {
      previewUrl: resolvedUrl,
      origin: new URL(resolvedUrl).origin,
      expiresAt: expiresAt ?? new Date(Date.now() + 15 * 60_000).toISOString(),
    },
  )
  return resolvedUrl
}
function setup(
  body = <HtmlAttachmentPreview attachment={file} />,
  options: {
    seedTokens?: Array<{ id: string; url: string; previewUrl?: string; expiresAt?: string }>
    sandboxMode?: boolean
  } = {},
) {
  if (!options.sandboxMode) {
    vi.spyOn(htmlPreviewPolicy, "buildHtmlPreviewSandboxUrl").mockReturnValue(null)
  }
  const owner = createApplicationOwner("viewer")
  owners.push(owner)
  const seedTargets: Array<{ id: string; url: string; previewUrl?: string; expiresAt?: string }> = options.seedTokens ?? [file]
  for (const target of seedTargets) {
    seedPreviewToken(owner, target, process.env.NEXT_PUBLIC_APP_VERSION ?? "", 0, target.previewUrl, target.expiresAt)
  }
  const tree = (node = body) => (
    <ApplicationOwnerProvider owner={owner}>
      <MessageBlockActionsContext value={true}>{node}</MessageBlockActionsContext>
    </ApplicationOwnerProvider>
  )
  const view = render(tree())
  return { ...view, owner, tree }
}
function frameMessage(frame: HTMLIFrameElement, data: unknown, over: MessageEventInit = {}) {
  fireEvent(window, new MessageEvent("message", { data, source: frame.contentWindow, origin: "null", ...over }))
}
function BackListener({ replacePath }: { replacePath: (path: string) => void }) {
  useNativeMobileBack({ dismissShellOverlay: () => false, parentPath: "/c/me", replacePath })
  return null
}
afterEach(() => { window.localStorage.removeItem(MESSAGE_BLOCK_EXPANDED_STORAGE_KEY); for (const owner of owners.splice(0)) owner.queryClient.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); theme.resolvedTheme = "light"; vi.useRealTimers() })

describe("HTML attachment frame", () => {
  it("keeps the filename out of content without host actions or hidden download controls", () => {
    const view = setup()
    expect(view.queryByText(file.name)).toBeNull()
    expect(view.queryByRole("group", { name: "Web preview actions" })).toBeNull()
    expect(view.container.querySelectorAll("button, a[download], [data-html-preview-actions]")).toHaveLength(0)
    expect(view.queryByRole("dialog")).toBeNull()
    expect(view.getByTestId(tid.htmlPreview("a1"))).not.toHaveAttribute("aria-modal")
    expect(view.getByTestId(tid.htmlPreview("a1"))).toHaveAccessibleName(file.name)
  })
  it("keeps one opaque-origin frame, caps expanded height at 2000px by default, and clamps to half viewport height when collapsed", () => {
    vi.stubEnv("NEXT_PUBLIC_APP_VERSION", "1.2.3")
    const originalInnerHeight = window.innerHeight
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 900 })
    try {
      const view = setup()
      const frame = view.getByTestId(tid.htmlPreviewFrame("a1")) as HTMLIFrameElement
      expect(frame).toHaveAttribute("src", "https://preview.alook.page/_att/tok_a1.sig?v=1.2.3")
      expect(frame.getAttribute("sandbox")).toBe("allow-scripts")
      expect(frame.getAttribute("sandbox")).not.toContain("allow-forms")
      expect(frame.getAttribute("sandbox")).not.toContain("allow-same-origin")
      expect(frame.getAttribute("sandbox")).not.toContain("allow-popups")
      expect(frame.getAttribute("sandbox")).not.toContain("allow-downloads")
      expect(frame).toHaveAttribute("referrerpolicy", "no-referrer")
      frameMessage(frame, { type: "alook-html-height", height: 123 }, { source: window })
      frameMessage(frame, { type: "alook-html-height", height: 123 }, { origin: "https://elsewhere.test" })
      for (const height of [NaN, Infinity, -2, "123"]) frameMessage(frame, { type: "alook-html-height", height })
      expect(frame.style.height).toBe("320px")
      frameMessage(frame, { type: "alook-html-height", height: 123.4 })
      expect(frame.style.height).toBe("124px")
      frameMessage(frame, { type: "alook-html-height", height: 999999 })
      expect(frame.style.height).toBe("2000px")
      expect(readHtmlPreviewMemoryHeight(view.owner.queryClient, "a1")).toBe(2000)
      frameMessage(frame, { type: "alook-html-ready" })
      expect(view.getByTestId(tid.htmlPreview("a1"))).toHaveAttribute("data-html-preview-status", "ready")
      fireEvent.click(view.getByRole("button", { name: "Collapse preview" }))
      expect(frame.style.height).toBe("450px")
      frameMessage(frame, { type: "alook-html-height", height: 1 })
      expect(frame.style.height).toBe("80px")
    } finally {
      Object.defineProperty(window, "innerHeight", { configurable: true, value: originalInnerHeight })
    }
  })
  it("mints scoped preview tokens via POST preview-token, updates on app version change, and recovers from untrusted/failed token fetches via Retry", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_VERSION", "1.2.3")
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "https://alook.ai")
      const version = url.searchParams.get("v") ?? ""
      return new Response(
        JSON.stringify({
          previewUrl: `https://preview.alook.page/_att/live_tok.sig?v=${encodeURIComponent(version)}`,
          origin: "https://preview.alook.page",
          expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_CONTRACT_VERSION),
          },
        },
      )
    })
    vi.stubGlobal("fetch", fetchMock)

    const view = setup(<HtmlAttachmentPreview attachment={file} />, { seedTokens: [] })
    const frame = await view.findByTestId(tid.htmlPreviewFrame("a1"))
    expect(frame).toHaveAttribute("src", "https://preview.alook.page/_att/live_tok.sig?v=1.2.3")
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/community/channels/c1/attachments/a1/preview-token?v=1.2.3",
      expect.objectContaining({ method: "POST" }),
    )
    const download = view.owner.queryClient.getQueryCache().find({ queryKey: fileDownloadKey(view.owner, file), exact: true })
    expect(download).toBeUndefined()

    vi.stubEnv("NEXT_PUBLIC_APP_VERSION", "1.2.4+build &next=2")
    view.rerender(view.tree(<HtmlAttachmentPreview attachment={file} />))
    await waitFor(() => {
      expect(view.getByTestId(tid.htmlPreviewFrame("a1"))).toHaveAttribute(
        "src",
        "https://preview.alook.page/_att/live_tok.sig?v=1.2.4%2Bbuild%20%26next%3D2",
      )
    })
    expect(view.owner.queryClient.getQueryCache().find({ queryKey: fileDownloadKey(view.owner, file), exact: true })).toBeUndefined()
    expect(file.url).toBe("/api/community/channels/c1/attachments/a1")

    // Untrusted origin from server must fail closed into Retry UI and recover on Retry
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          previewUrl: "https://alook.ai/c/preview/channels/c1/attachments/a2?preview=html",
          origin: "https://alook.ai",
          expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_CONTRACT_VERSION),
          },
        },
      ),
    )
    const untrustedFile = { ...file, id: "a2", url: "/api/community/channels/c1/attachments/a2" }
    const untrustedView = setup(<HtmlAttachmentPreview attachment={untrustedFile} />, { seedTokens: [] })
    await waitFor(() => expect(untrustedView.getByRole("alert")).toHaveTextContent("Preview didn't finish loading."))
    expect(untrustedView.queryByTestId(tid.htmlPreviewFrame("a2"))).toBeNull()
    fireEvent.click(untrustedView.getByRole("button", { name: "Retry" }))
    const recoveredFrame = await untrustedView.findByTestId(tid.htmlPreviewFrame("a2"))
    expect(recoveredFrame).toHaveAttribute("src", expect.stringMatching(/^https:\/\/preview\.alook\.page\/_att\//))
  })
  it("posts updated Alook theme without replacing the document", () => {
    const view = setup(), frame = view.getByTestId(tid.htmlPreviewFrame("a1")) as HTMLIFrameElement
    const post = vi.spyOn(frame.contentWindow!, "postMessage")
    document.documentElement.style.setProperty("--background", "#fefdfb")
    frameMessage(frame, { type: "alook-html-ready" })
    expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ type: "alook-html-theme", dark: false, variables: expect.objectContaining({ "--background": "#fefdfb" }) }), "*")
    theme.resolvedTheme = "dark"
    view.rerender(view.tree(<HtmlAttachmentPreview attachment={file} />))
    expect(view.getByTestId(tid.htmlPreviewFrame("a1"))).toBe(frame)
    expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ dark: true }), "*")
    document.documentElement.style.removeProperty("--background")
  })
  it("keeps a static placeholder with one loading spinner until the current lazy frame reports ready", () => {
    let intersect: IntersectionObserverCallback | undefined
    vi.stubGlobal("IntersectionObserver", class { constructor(callback: IntersectionObserverCallback) { intersect = callback } observe() {} disconnect() {} })
    const view = setup()
    const preview = view.getByTestId(tid.htmlPreview("a1"))
    const loading = view.getByRole("status", { name: "Loading preview…" })
    expect(preview.querySelectorAll("button, a[download], [data-html-preview-actions]")).toHaveLength(0)
    expect(loading).toHaveAttribute("data-slot", "skeleton")
    expect(loading).toHaveClass("inset-y-0", "inset-x-1", "bg-muted", "animate-none", "rounded-none")
    expect(loading).not.toHaveClass("animate-pulse")
    expect(loading.querySelector("svg")).toHaveClass("motion-safe:animate-spin")
    expect(loading.textContent).toBe("")
    expect(loading.querySelector("svg")).toHaveAttribute("aria-hidden", "true")
    expect(preview.style.height).toBe("320px")
    expect(view.queryByTestId(tid.htmlPreviewFrame("a1"))).toBeNull()
    expect([...preview.children]).toEqual([loading])
    act(() => intersect!([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver))
    const frame = view.getByTestId(tid.htmlPreviewFrame("a1")) as HTMLIFrameElement
    expect(preview.style.height).toBe("")
    expect(frame.style.height).toBe("320px")
    fireEvent.load(frame)
    frameMessage(frame, { type: "alook-html-ready" }, { source: window })
    expect(view.getByRole("status", { name: "Loading preview…" })).toBe(loading)
    frameMessage(frame, { type: "alook-html-ready" })
    expect(view.queryByRole("status", { name: "Loading preview…" })).toBeNull()
    expect(preview.querySelector('[data-slot="skeleton"]')).toBeNull()
    expect(preview).toHaveClass("bg-transparent")
    expect(frame).toHaveClass("bg-transparent")
    expect(view.getByTestId(tid.htmlPreviewFrame("a1"))).toBe(frame)
    expect(preview).toHaveAttribute("data-html-preview-status", "ready")
    const toolbar = view.getByRole("toolbar", { name: "Web preview actions" })
    expect(preview.querySelectorAll("a[download], [data-html-preview-actions]")).toHaveLength(0)
    expect(toolbar.querySelectorAll("button")).toHaveLength(1)
    expect(view.getByRole("button", { name: "View fullscreen" })).toBeInTheDocument()
    expect(view.queryByRole("button", { name: "Expand preview" })).toBeNull()
    const stickyBar = toolbar.parentElement!
    expect(stickyBar).toHaveAttribute("data-slot", "message-block-action-bar-sticky")
    expect(stickyBar.className).not.toContain("h-0")
    const overlay = stickyBar.parentElement!
    expect(overlay).toHaveAttribute("data-slot", "message-block-action-bar-overlay")
    expect(overlay.className).toContain("absolute")
    expect(overlay.className).toContain("inset-0")
    expect(overlay.className).toContain("z-30")
    expect([...preview.children]).toEqual([overlay, frame])
  })
  it("leaves native Back to the normal page route with an inline preview", () => {
    const originalUrl = window.location.href
    const replacePath = vi.fn((path: string) => window.history.replaceState(null, "", path))
    window.history.replaceState(null, "", "/c/channels/server/channel")
    try {
      const view = setup(<><BackListener replacePath={replacePath} /><textarea aria-label="Host draft" defaultValue="saved draft" /><HtmlAttachmentPreview attachment={file} /></>)
      const frame = view.getByTestId(tid.htmlPreviewFrame("a1"))
      const event = new Event(NATIVE_MOBILE_BACK_EVENT, { cancelable: true })
      act(() => { window.dispatchEvent(event) })
      expect(event.defaultPrevented).toBe(true)
      expect(replacePath).toHaveBeenCalledExactlyOnceWith("/c/me")
      expect(view.getByTestId(tid.htmlPreviewFrame("a1"))).toBe(frame)
      expect(view.queryByRole("dialog")).toBeNull()
      expect(view.getByRole("textbox", { name: "Host draft" })).toHaveValue("saved draft")
    } finally { window.history.replaceState(null, "", originalUrl) }
  })
  it("waits until near the viewport and cleans up on owner retirement", () => {
    let intersect: IntersectionObserverCallback | undefined
    const disconnect = vi.fn()
    vi.stubGlobal("IntersectionObserver", class { constructor(callback: IntersectionObserverCallback) { intersect = callback } observe() {} disconnect = disconnect })
    const view = setup()
    expect(view.queryByTestId(tid.htmlPreviewFrame("a1"))).toBeNull()
    act(() => intersect!([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver))
    const frame = view.getByTestId(tid.htmlPreviewFrame("a1")) as HTMLIFrameElement
    act(() => retireApplicationOwner(view.owner))
    expect(view.queryByTestId(tid.htmlPreview("a1"))).toBeNull()
    frameMessage(frame, { type: "alook-html-ready" })
    expect(view.queryByTestId(tid.htmlPreview("a1"))).toBeNull()
    expect(disconnect).toHaveBeenCalled()
  })
  it("rejects a late message from a replaced attachment frame", () => {
    const second = { ...file, id: "a2", url: "/api/community/channels/c1/attachments/a2" }
    const view = setup(<HtmlAttachmentPreview attachment={file} />, { seedTokens: [file, second] })
    const previous = (view.getByTestId(tid.htmlPreviewFrame("a1")) as HTMLIFrameElement).contentWindow
    view.rerender(view.tree(<HtmlAttachmentPreview attachment={second} />))
    const current = view.getByTestId(tid.htmlPreviewFrame("a2")) as HTMLIFrameElement
    fireEvent(window, new MessageEvent("message", { origin: "null", source: previous, data: { type: "alook-html-ready" } }))
    fireEvent(window, new MessageEvent("message", { origin: "null", source: previous, data: { type: "alook-html-height", height: 999 } }))
    expect(current.style.height).toBe("320px")
    expect(view.getByTestId(tid.htmlPreview("a2"))).toHaveAttribute("data-html-preview-status", "loading")
    frameMessage(current, { type: "alook-html-ready" })
    expect(view.getByTestId(tid.htmlPreview("a2"))).toHaveAttribute("data-html-preview-status", "ready")
  })
  it("shows a recoverable retry state on timeout, recovers on retry or remount, and keeps surrounding text", () => {
    vi.useFakeTimers()
    let intersect: IntersectionObserverCallback | undefined
    vi.stubGlobal("IntersectionObserver", class { constructor(callback: IntersectionObserverCallback) { intersect = callback } observe() {} unobserve() {} disconnect() {} })
    const view = setup(<MessageBodyView plugins={{}} text={"before\n\n[alook-html-preview](a1)\n\nafter"} attachments={[file]} />)
    seedPreviewToken(view.owner, file, "", 1)
    const root = view.getByTestId(tid.htmlPreview("a1"))
    act(() => intersect!([{ target: root, isIntersecting: true } as unknown as IntersectionObserverEntry], {} as IntersectionObserver))
    act(() => vi.advanceTimersByTime(15_000))
    expect(view.queryByTestId(tid.htmlPreviewFrame("a1"))).toBeNull()
    expect(view.getByTestId(tid.htmlPreview("a1"))).toHaveAttribute("data-html-preview-status", "error")
    expect(view.queryByRole("status")).toBeNull()
    expect(view.getByRole("alert")).toHaveTextContent("Preview didn't finish loading.")
    expect(view.container).toHaveTextContent("before")
    expect(view.container).toHaveTextContent("after")

    fireEvent.click(view.getByRole("button", { name: "Retry" }))
    expect(view.getByTestId(tid.htmlPreview("a1"))).toHaveAttribute("data-html-preview-status", "loading")
    const retriedFrame = view.getByTestId(tid.htmlPreviewFrame("a1")) as HTMLIFrameElement
    frameMessage(retriedFrame, { type: "alook-html-ready" })
    expect(view.getByTestId(tid.htmlPreview("a1"))).toHaveAttribute("data-html-preview-status", "ready")
    expect(view.queryByRole("alert")).toBeNull()

    // Scrolling off-screen and back on-screen after an error also resets cleanly
    act(() => intersect!([{ target: root, isIntersecting: false } as unknown as IntersectionObserverEntry], {} as IntersectionObserver))
    act(() => intersect!([{ target: root, isIntersecting: true } as unknown as IntersectionObserverEntry], {} as IntersectionObserver))
    act(() => vi.advanceTimersByTime(15_000))
    expect(view.getByTestId(tid.htmlPreview("a1"))).toHaveAttribute("data-html-preview-status", "error")
    act(() => intersect!([{ target: root, isIntersecting: false } as unknown as IntersectionObserverEntry], {} as IntersectionObserver))
    act(() => intersect!([{ target: root, isIntersecting: true } as unknown as IntersectionObserverEntry], {} as IntersectionObserver))
    expect(view.getByTestId(tid.htmlPreview("a1"))).toHaveAttribute("data-html-preview-status", "loading")
    const reenteredFrame = view.getByTestId(tid.htmlPreviewFrame("a1")) as HTMLIFrameElement
    frameMessage(reenteredFrame, { type: "alook-html-ready" })
    expect(view.getByTestId(tid.htmlPreview("a1"))).toHaveAttribute("data-html-preview-status", "ready")
  })
  it("stays ready past 15s after theme toggles and late fontSheet load, sending fontSheet once per frame load", () => {
    vi.useFakeTimers()
    const view = setup()
    const frame = view.getByTestId(tid.htmlPreviewFrame("a1")) as HTMLIFrameElement
    const post = vi.spyOn(frame.contentWindow!, "postMessage")
    const fontCss = "@font-face{font-family:'PreviewSans';src:url(data:font/woff2;base64,AA)}"

    frameMessage(frame, { type: "alook-html-theme-request" })
    frameMessage(frame, { type: "alook-html-ready" })
    expect(view.getByTestId(tid.htmlPreview("a1"))).toHaveAttribute("data-html-preview-status", "ready")

    // Async fontSheet finishes after ready
    act(() => {
      view.owner.queryClient.setQueryData(applicationKey(view.owner, "html-preview-fonts", []), fontCss)
    })

    // Multiple theme toggles after ready + fontSheet load
    theme.resolvedTheme = "dark"
    view.rerender(view.tree(<HtmlAttachmentPreview attachment={file} />))
    theme.resolvedTheme = "light"
    view.rerender(view.tree(<HtmlAttachmentPreview attachment={file} />))

    // Must not self-destruct 15s+ later
    act(() => vi.advanceTimersByTime(20_000))
    expect(view.getByTestId(tid.htmlPreview("a1"))).toHaveAttribute("data-html-preview-status", "ready")
    expect(view.getByTestId(tid.htmlPreviewFrame("a1"))).toBe(frame)

    const themeMessages = post.mock.calls
      .map(([payload]) => payload as { type?: string; fontSheet?: string })
      .filter((payload) => payload?.type === "alook-html-theme")
    const withFontSheet = themeMessages.filter((payload) => typeof payload.fontSheet === "string")
    expect(withFontSheet).toHaveLength(1)
    expect(withFontSheet[0]?.fontSheet).toBe(fontCss)
  })
  it("synchronously restores cached naturalHeight on remount and dynamically re-clamps collapsed height on viewport resize", () => {
    const originalInnerHeight = window.innerHeight
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 })
    try {
      const view = setup()
      const frame = view.getByTestId(tid.htmlPreviewFrame("a1")) as HTMLIFrameElement
      expect(frame.style.height).toBe("320px")
      frameMessage(frame, { type: "alook-html-height", height: 642 })
      frameMessage(frame, { type: "alook-html-ready" })
      expect(frame.style.height).toBe("642px")
      expect(readHtmlPreviewMemoryHeight(view.owner.queryClient, "a1")).toBe(642)

      fireEvent.click(view.getByRole("button", { name: "Collapse preview" }))
      expect(frame.style.height).toBe("400px")

      Object.defineProperty(window, "innerHeight", { configurable: true, value: 1600 })
      fireEvent(window, new Event("resize"))
      expect(frame.style.height).toBe("642px")

      view.rerender(view.tree(<div />))
      view.rerender(view.tree(<HtmlAttachmentPreview attachment={file} />))
      const remounted = view.getByTestId(tid.htmlPreviewFrame("a1")) as HTMLIFrameElement
      expect(remounted.style.height).toBe("642px")
    } finally {
      Object.defineProperty(window, "innerHeight", { configurable: true, value: originalInnerHeight })
    }
  })

  it("renders expanded up to 2000px by default, caps collapsed height from the nearest scroll-area viewport, applies dynamic scroll-fade, and drives scroll-to from the outer overlay scrollbar", () => {
    vi.useFakeTimers()
    const view = setup(
      <div data-slot="scroll-area-viewport" data-testid="inbox-viewport">
        <HtmlAttachmentPreview attachment={file} />
      </div>,
    )
    const viewport = view.getByTestId("inbox-viewport")
    Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 600 })
    fireEvent(window, new Event("resize"))

    const preview = view.getByTestId(tid.htmlPreview("a1"))
    const frame = view.getByTestId(tid.htmlPreviewFrame("a1")) as HTMLIFrameElement
    const post = vi.spyOn(frame.contentWindow!, "postMessage")

    frameMessage(frame, { type: "alook-html-height", height: 220 })
    frameMessage(frame, { type: "alook-html-ready" })
    expect(frame.style.height).toBe("220px")
    expect(frame).toHaveAttribute("data-scroll-fade", "none")
    expect(preview.querySelector('[data-slot="html-preview-scrollbar"]')).toBeNull()
    expect(view.queryByRole("button", { name: "Collapse preview" })).toBeNull()
    expect(view.queryByRole("button", { name: "Expand preview" })).toBeNull()

    frameMessage(frame, { type: "alook-html-height", height: 2000 })
    expect(frame.style.height).toBe("2000px")
    const collapseButton = view.getByRole("button", { name: "Collapse preview" })
    expect(collapseButton).toHaveAttribute("aria-pressed", "true")
    fireEvent.click(collapseButton)

    frameMessage(frame, { type: "alook-html-scroll", scrollTop: 0, scrollHeight: 2400, clientHeight: 300 })
    expect(frame.style.height).toBe("300px")
    expect(frame).toHaveAttribute("data-scroll-fade", "bottom")
    expect(buildHtmlPreviewScrollFadeMask("bottom")).toContain("calc(100% - 36px)")
    expect(buildHtmlPreviewScrollFadeMask("bottom")).not.toContain("transparent 0px, black 28px")

    const scrollbar = preview.querySelector<HTMLElement>('[data-slot="html-preview-scrollbar"]')!
    expect(scrollbar).not.toBeNull()
    expect(scrollbar).toHaveAttribute("aria-hidden", "true")
    expect(scrollbar).toHaveAttribute("data-visible", "false")
    expect(preview.querySelectorAll("a[download], [data-html-preview-actions]")).toHaveLength(0)
    expect(view.getByRole("button", { name: "Expand preview" })).toBeInTheDocument()
    expect(view.getByRole("button", { name: "View fullscreen" })).toBeInTheDocument()

    frameMessage(frame, { type: "alook-html-scroll", scrollTop: 400, scrollHeight: 2400, clientHeight: 300 })
    expect(frame).toHaveAttribute("data-scroll-fade", "both")
    expect(buildHtmlPreviewScrollFadeMask("both")).toContain("transparent 0px, black 28px")
    expect(buildHtmlPreviewScrollFadeMask("both")).toContain("calc(100% - 36px)")
    expect(scrollbar).toHaveAttribute("data-visible", "true")

    act(() => { vi.advanceTimersByTime(800) })
    expect(scrollbar).toHaveAttribute("data-visible", "false")

    frameMessage(frame, { type: "alook-html-scroll", scrollTop: 2100, scrollHeight: 2400, clientHeight: 300 })
    expect(frame).toHaveAttribute("data-scroll-fade", "top")
    expect(buildHtmlPreviewScrollFadeMask("top")).toContain("transparent 0px, black 28px")
    expect(buildHtmlPreviewScrollFadeMask("top")).not.toContain("calc(100% - 36px)")

    fireEvent.pointerEnter(preview, { pointerType: "mouse" })
    expect(scrollbar).toHaveAttribute("data-visible", "true")

    vi.spyOn(scrollbar, "getBoundingClientRect").mockReturnValue({
      top: 0, bottom: 300, left: 0, right: 10, width: 10, height: 300, x: 0, y: 0, toJSON: () => ({}),
    })
    fireEvent.pointerDown(scrollbar, { button: 0, clientY: 150, pointerId: 1 })
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: "alook-html-scroll-to" }), "*")
    fireEvent(window, new Event("pointerup"))

    // Direct lostpointercapture ends scrollbar drag while bubbled child lostpointercapture is ignored.
    post.mockClear()
    const thumb = preview.querySelector<HTMLElement>('[data-slot="html-preview-scrollbar-thumb"]')!
    fireEvent.pointerDown(scrollbar, { button: 0, clientY: 100, pointerId: 4 })
    expect(post).toHaveBeenCalledTimes(1)
    post.mockClear()

    const bubbledLost = new Event("lostpointercapture", { bubbles: true })
    Object.defineProperty(bubbledLost, "pointerId", { value: 4 })
    fireEvent(thumb, bubbledLost)
    const moveDuringDrag = new Event("pointermove")
    Object.defineProperty(moveDuringDrag, "pointerId", { value: 4 })
    Object.defineProperty(moveDuringDrag, "clientY", { value: 140 })
    fireEvent(window, moveDuringDrag)
    expect(post).toHaveBeenCalledTimes(1)
    post.mockClear()

    const directLost = new Event("lostpointercapture", { bubbles: true })
    Object.defineProperty(directLost, "pointerId", { value: 4 })
    fireEvent(scrollbar, directLost)
    const moveAfterLost = new Event("pointermove")
    Object.defineProperty(moveAfterLost, "pointerId", { value: 4 })
    Object.defineProperty(moveAfterLost, "clientY", { value: 180 })
    fireEvent(window, moveAfterLost)
    expect(post).not.toHaveBeenCalled()
  })
  it("prioritizes scroll-area-viewport over message-list-content parentElement when nested inside ScrollAreaContent", () => {
    const view = setup(
      <div data-slot="scroll-area-viewport" data-testid="outer-viewport">
        <div data-slot="scroll-area-content" data-testid="tall-content">
          <div data-message-list-content>
            <HtmlAttachmentPreview attachment={file} />
          </div>
        </div>
      </div>,
    )
    const viewport = view.getByTestId("outer-viewport")
    const content = view.getByTestId("tall-content")
    Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 500 })
    Object.defineProperty(content, "clientHeight", { configurable: true, value: 2400 })
    fireEvent(window, new Event("resize"))

    const frame = view.getByTestId(tid.htmlPreviewFrame("a1")) as HTMLIFrameElement
    frameMessage(frame, { type: "alook-html-height", height: 1200 })
    frameMessage(frame, { type: "alook-html-ready" })
    expect(frame.style.height).toBe("1200px")
    expect(readHtmlPreviewMemoryHeight(view.owner.queryClient, "a1")).toBe(1200)

    fireEvent.click(view.getByRole("button", { name: "Collapse preview" }))
    expect(frame.style.height).toBe("250px")
  })
  it("shrinks an expanded preview cleanly from placeholder or grown heights when non-overflowing scroll metrics reflect the old frame height", () => {
    const view = setup(
      <div data-slot="scroll-area-viewport" data-testid="shrink-viewport">
        <HtmlAttachmentPreview attachment={file} />
      </div>,
    )
    Object.defineProperty(view.getByTestId("shrink-viewport"), "clientHeight", { configurable: true, value: 500 })
    fireEvent(window, new Event("resize"))

    const frame = view.getByTestId(tid.htmlPreviewFrame("a1")) as HTMLIFrameElement
    expect(frame.style.height).toBe("320px")

    frameMessage(frame, { type: "alook-html-height", height: 160 })
    frameMessage(frame, { type: "alook-html-scroll", scrollTop: 0, scrollHeight: 320, clientHeight: 320 })
    frameMessage(frame, { type: "alook-html-ready" })
    expect(frame.style.height).toBe("160px")
    expect(view.queryByRole("button", { name: "Collapse preview" })).toBeNull()

    frameMessage(frame, { type: "alook-html-height", height: 600 })
    frameMessage(frame, { type: "alook-html-scroll", scrollTop: 0, scrollHeight: 600, clientHeight: 600 })
    expect(frame.style.height).toBe("600px")
    expect(view.getByRole("button", { name: "Collapse preview" })).toBeInTheDocument()

    frameMessage(frame, { type: "alook-html-height", height: 160 })
    expect(frame.style.height).toBe("160px")
    expect(view.queryByRole("button", { name: "Collapse preview" })).toBeNull()
  })

  it("avoids synchronous scroll-container layout reads inside attachRoot and reuses ResizeObserver-observed height", () => {
    const observers: Array<{ callback: ResizeObserverCallback; targets: Element[] }> = []
    vi.stubGlobal("ResizeObserver", class {
      targets: Element[] = []
      callback: ResizeObserverCallback
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback
        observers.push(this)
      }
      observe(target: Element) { this.targets.push(target) }
      unobserve(target: Element) { this.targets = this.targets.filter((t) => t !== target) }
      disconnect() { this.targets = [] }
    })

    const clientHeightReads = vi.fn(() => 640)
    const rectReads = vi.fn(() => ({ height: 640 } as DOMRect))
    const secondFile = { ...file, id: "a2", url: "/api/community/channels/c1/attachments/a2" }
    const view = setup(
      <div
        data-slot="scroll-area-viewport"
        data-testid="ro-viewport"
        ref={(node) => {
          if (!node) return
          Object.defineProperty(node, "clientHeight", { configurable: true, get: clientHeightReads })
          node.getBoundingClientRect = rectReads
        }}
      >
        <HtmlAttachmentPreview attachment={file} />
      </div>,
      { seedTokens: [file, secondFile] },
    )

    // Initial mount must NOT perform synchronous layout reads on the scroll viewport inside attachRoot.
    expect(clientHeightReads).not.toHaveBeenCalled()
    expect(rectReads).not.toHaveBeenCalled()

    const viewport = view.getByTestId("ro-viewport")
    const ro = observers.find((entry) => entry.targets.includes(viewport))
    expect(ro).toBeDefined()
    act(() => {
      ro!.callback([
        {
          target: viewport,
          contentBoxSize: [{ blockSize: 640, inlineSize: 390 }],
          contentRect: { height: 640, width: 390 },
        } as unknown as ResizeObserverEntry,
      ], ro as unknown as ResizeObserver)
    })
    expect(clientHeightReads).not.toHaveBeenCalled()
    expect(rectReads).not.toHaveBeenCalled()

    const frame = view.getByTestId(tid.htmlPreviewFrame("a1")) as HTMLIFrameElement
    frameMessage(frame, { type: "alook-html-height", height: 1200 })
    frameMessage(frame, { type: "alook-html-ready" })
    fireEvent.click(view.getByRole("button", { name: "Collapse preview" }))
    expect(frame.style.height).toBe("320px")

    // Mounting a sibling preview in the same viewport reuses cached observed height with 0 sync layout reads.
    view.rerender(view.tree(
      <div data-slot="scroll-area-viewport" data-testid="ro-viewport">
        <HtmlAttachmentPreview attachment={file} />
        <HtmlAttachmentPreview attachment={secondFile} />
      </div>,
    ))
    expect(clientHeightReads).not.toHaveBeenCalled()
    expect(rectReads).not.toHaveBeenCalled()
    const frame2 = view.getByTestId(tid.htmlPreviewFrame("a2")) as HTMLIFrameElement
    frameMessage(frame2, { type: "alook-html-height", height: 1200 })
    frameMessage(frame2, { type: "alook-html-ready" })
    const collapseButtons = view.getAllByRole("button", { name: "Collapse preview" })
    fireEvent.click(collapseButtons[collapseButtons.length - 1]!)
    expect(frame2.style.height).toBe("320px")
  })
})

describe("HTML marker rendering", () => {
  it("splits inline text around a single block and consumes repeated markers", () => {
    const view = setup(<MessageBodyView plugins={{}} text="before [alook-html-preview](a1) after\n\n[alook-html-preview](a1)" attachments={[file]} />)
    expect(view.getAllByTestId(tid.htmlPreview("a1"))).toHaveLength(1)
    expect(view.container.textContent).toContain("before")
    expect(view.container.textContent).toContain("after")
    const body = view.container.querySelector(".message-markdown-blocks")!
    expect([...body.children].map((node) => node.tagName)).toEqual(["P", "DIV", "P"])
    expect(view.container.querySelector("p [data-html-preview]")).toBeNull()
  })
  it("does not execute typed HTML tags or let them duplicate a valid marker", () => {
    const literal = '<htmlpreview data-attachment-id="a1"></htmlpreview>'
    const body = (text: string) => <MessageBodyView plugins={{}} text={text} attachments={[file]} />
    const view = setup(body(literal))
    expect(view.container.querySelector("iframe")).toBeNull()
    view.rerender(view.tree(body("[alook-html-preview](a1)\n\n" + literal)))
    expect(view.getAllByTestId(tid.htmlPreview("a1"))).toHaveLength(1)
  })
  it("retains the current document when canonical attachments are republished", () => {
    const text = "[alook-html-preview](a1)"
    const body = () => <MessageBodyView plugins={{}} text={text} attachments={[{ ...file }]} />
    const view = setup(body())
    const frame = view.getByTestId(tid.htmlPreviewFrame("a1"))
    view.rerender(view.tree(body()))
    expect(view.getByTestId(tid.htmlPreviewFrame("a1"))).toBe(frame)
  })
  it("leaves an unassociated or escaped ID inert", () => {
    const view = setup(<MessageBodyView plugins={{}} text="[alook-html-preview](foreign)\n\n\\[alook-html-preview](a1)" attachments={[file]} />)
    expect(view.container.querySelector("iframe")).toBeNull()
  })
})


describe("HTML preview full message compositions", () => {
  it("removes an all-consumed attachment group and keeps mixed image indices stable", () => {
    const message = { id: "m1", type: "chat" as const, authorId: "viewer", grouped: false,
      content: "[alook-html-preview](a1)", attachments: [file] }
    const body = (mixed = false) => <Message m={{ ...message, attachments: mixed
      ? [file, { kind: "image", name: "photo.png", url: "/photo.png", width: 80, height: 80 }] : [file] }}
      onOpenThread={() => undefined} viewerUserId="viewer" />
    const view = setup(body())
    expect(view.getAllByTestId(tid.htmlPreview("a1"))).toHaveLength(1)
    const content = view.container.querySelector('[data-community-message-body]')!.closest(".relative.flex.min-w-0.flex-1.flex-col.gap-1")!
    expect(Array.from(content.children).filter(child => child.matches("div.flex.flex-col.gap-2") && child.childElementCount === 0)).toHaveLength(0)
    view.rerender(view.tree(body(true)))
    expect(view.getByTestId(tid.messageImage("m1", 1))).toBeInTheDocument()
    expect(view.queryByTestId(tid.messageImage("m1", 0))).toBeNull()
    expect(view.queryByTestId(tid.attachmentCard("demo.html"))).toBeNull()
  })

  it.each(["row", "opener"])("deduplicates preview and attachment cards in the actual %s", (surface) => {
    const message = {
      id: "m1", type: "chat" as const, authorId: "viewer", authorName: "Viewer", createdAt: "2026-10-28T08:00:00Z", grouped: false,
      content: "before [alook-html-preview](a1) after\n\n[alook-html-preview](a1)",
      attachments: [file, { ...file, id: "ordinary", name: "ordinary.txt", contentType: "text/plain" }],
    }
    opener.message = message
    const body = surface === "row"
      ? <Message m={message} onOpenThread={() => undefined} viewerUserId="viewer" />
      : <ThreadOpener parentMessageId="m1" parentChannelId="c1" serverId="s1" viewerUserId="viewer" />
    const view = setup(body)
    expect(view.getAllByTestId(tid.htmlPreview("a1"))).toHaveLength(1)
    expect(view.queryByTestId(tid.attachmentCard("demo.html"))).toBeNull()
    expect(view.getAllByTestId(tid.attachmentCard("ordinary.txt"))).toHaveLength(1)
    expect(view.container.textContent).toContain("before")
    expect(view.container.textContent).toContain("after")
  })

  it("demounts off-screen iframes while preserving reserved height and shares viewport listeners across previews", () => {
    const callbacks = new Set<IntersectionObserverCallback>()
    const ioInstances: Array<IntersectionObserverInit | undefined> = []
    class SharedIO {
      observe = vi.fn()
      unobserve = vi.fn()
      disconnect = vi.fn()
      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        ioInstances.push(options)
        callbacks.add(callback)
      }
    }
    vi.stubGlobal("IntersectionObserver", SharedIO)
    const addWindowListener = vi.spyOn(window, "addEventListener")
    const secondFile = { ...file, id: "a2", url: "/api/community/channels/c1/attachments/a2" }
    const view = setup(
      <>
        <HtmlAttachmentPreview attachment={file} />
        <HtmlAttachmentPreview attachment={secondFile} />
      </>,
      { seedTokens: [file, secondFile] },
    )

    expect(ioInstances).toHaveLength(1)
    expect(ioInstances[0]?.rootMargin).toBe("1200px 0px")
    const firstRoot = view.getByTestId(tid.htmlPreview("a1"))
    const secondRoot = view.getByTestId(tid.htmlPreview("a2"))

    act(() => {
      for (const cb of callbacks) {
        cb([
          { target: firstRoot, isIntersecting: true } as unknown as IntersectionObserverEntry,
          { target: secondRoot, isIntersecting: true } as unknown as IntersectionObserverEntry,
        ], {} as IntersectionObserver)
      }
    })

    const frame1 = view.getByTestId(tid.htmlPreviewFrame("a1")) as HTMLIFrameElement
    expect(view.getByTestId(tid.htmlPreviewFrame("a2"))).toBeInTheDocument()
    frameMessage(frame1, { type: "alook-html-height", height: 260 })
    expect(frame1.style.height).toBe("260px")

    const messageListeners = addWindowListener.mock.calls.filter(([type]) => String(type) === "message")
    const resizeListeners = addWindowListener.mock.calls.filter(([type]) => String(type) === "resize")
    expect(messageListeners).toHaveLength(1)
    expect(resizeListeners).toHaveLength(1)

    act(() => {
      for (const cb of callbacks) {
        cb([{ target: firstRoot, isIntersecting: false } as unknown as IntersectionObserverEntry], {} as IntersectionObserver)
      }
    })
    expect(view.queryByTestId(tid.htmlPreviewFrame("a1"))).toBeNull()
    expect(firstRoot.style.height).toBe("260px")
    expect(view.getByTestId(tid.htmlPreviewFrame("a2"))).toBeInTheDocument()
  })

  it("renders inline and fullscreen iframe src matching the isolated preview.alook.page WebView contract", () => {
    const contract = JSON.parse(
      readFileSync(
        resolve(import.meta.dirname, "../../../../../../desktop/src-tauri/native-webview-iframe-contract.json"),
        "utf8",
      ),
    ) as {
      inlineHtmlPreview: {
        channelId: string
        attachmentId: string
        appVersion: string
        allowedProduction: string[]
      }
    }
    const { channelId, attachmentId, appVersion, allowedProduction } = contract.inlineHtmlPreview
    vi.stubEnv("NEXT_PUBLIC_APP_VERSION", appVersion)

    const rawUrl = attachmentUrl(channelId, attachmentId)
    expect(isNativeAllowedAppPath(new URL(rawUrl, "https://alook.ai").pathname)).toBe(false)

    const expectedProdUrl = allowedProduction[0]!
    const contractFile = { ...file, id: attachmentId, url: rawUrl }
    const view = setup(<HtmlAttachmentPreview attachment={contractFile} />, {
      seedTokens: [{ id: attachmentId, url: rawUrl, previewUrl: expectedProdUrl }],
    })
    const inlineFrame = view.getByTestId(tid.htmlPreviewFrame(attachmentId)) as HTMLIFrameElement
    const inlineSrc = inlineFrame.getAttribute("src")
    expect(inlineSrc).toBe(expectedProdUrl)
    expect(verifyHtmlPreviewUrl(inlineSrc!, "https://alook.ai").ok).toBe(true)
    expect(isNativeAllowedAppPath(new URL(inlineSrc!).pathname)).toBe(false)

    frameMessage(inlineFrame, { type: "alook-html-ready" })
    fireEvent.click(view.getByRole("button", { name: "View fullscreen" }))
    const allFrames = Array.from(document.querySelectorAll("iframe"))
    const fullscreenFrame = allFrames.find((candidate) => candidate !== inlineFrame)
    expect(fullscreenFrame).toBeDefined()
    const fullscreenSrc = fullscreenFrame!.getAttribute("src")
    expect(fullscreenSrc).toBe(expectedProdUrl)
    expect(verifyHtmlPreviewUrl(fullscreenSrc!, "https://alook.ai").ok).toBe(true)
  })

  it.each(["fullscreen", "pane"])("re-mints a fresh token when opening %s near expiry and on Retry after timeout", async mode => {
    function PreviewHost() {
      const [pane, setPane] = useState<DesktopPaneContent | null>(null)
      return (
        <DesktopPaneContext value={mode === "pane" ? setPane : null}>
          {pane ? <section aria-label={pane.title}>{typeof pane.body === "function" ? pane.body(() => setPane(null)) : pane.body}</section> : <HtmlAttachmentPreview attachment={file} />}
        </DesktopPaneContext>
      )
    }
    if (mode === "pane") await import("./annotate-sidepanel-shell")
    vi.useFakeTimers()
    const mintedUrls = [
      "https://preview.alook.page/_att/fresh_open.sig",
      "https://preview.alook.page/_att/fresh_retry.sig",
    ]
    let mintIndex = 0
    const fetchMock = vi.fn(async () => {
      const nextUrl = mintedUrls[mintIndex++] ?? "https://preview.alook.page/_att/extra.sig"
      return new Response(
        JSON.stringify({
          previewUrl: nextUrl,
          origin: "https://preview.alook.page",
          expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_CONTRACT_VERSION),
          },
        },
      )
    })
    vi.stubGlobal("fetch", fetchMock)

    const view = setup(<PreviewHost />, {
      seedTokens: [
        {
          id: file.id,
          url: file.url,
          previewUrl: "https://preview.alook.page/_att/expiring_soon.sig",
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
        },
      ],
    })
    const inlineFrame = view.getByTestId(tid.htmlPreviewFrame("a1")) as HTMLIFrameElement
    expect(inlineFrame).toHaveAttribute("src", "https://preview.alook.page/_att/expiring_soon.sig")
    expect(fetchMock).not.toHaveBeenCalled()
    frameMessage(inlineFrame, { type: "alook-html-ready" })

    fireEvent.click(view.getByRole("button", { name: mode === "pane" ? "Open in side panel" : "View fullscreen" }))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    if (mode === "pane") expect(inlineFrame.isConnected).toBe(false)
    const getFullscreenFrame = () =>
      Array.from(document.querySelectorAll("iframe")).find((candidate) => candidate.dataset.testid !== tid.htmlPreviewFrame("a1"))
    expect(getFullscreenFrame()).toHaveAttribute("src", mintedUrls[0])
    if (mode === "pane") {
      expect(view.getByRole("button", { name: "Annotate" })).toBeDisabled()
    }

    await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
    const dialog = mode === "pane" ? view.getByRole("region", { name: file.name }) : view.getByRole("dialog")
    const retryButton = Array.from(dialog.querySelectorAll("button")).find((btn) => btn.textContent === "Retry")
    expect(retryButton).toBeDefined()
    if (mode === "pane") {
      expect(view.getByRole("button", { name: "Annotate" })).toBeDisabled()
    }
    fireEvent.click(retryButton!)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(getFullscreenFrame()).toHaveAttribute("src", mintedUrls[1])
    if (mode === "pane") {
      frameMessage(getFullscreenFrame() as HTMLIFrameElement, { type: "alook-html-ready" })
      expect(view.getByRole("button", { name: "Annotate" })).toBeEnabled()
    }
  })

  it("expands fullscreen iframe past 2000px inside ScrollArea, supports scroll-metrics fallback, shrinks cleanly, and breaks consecutive growth loops", () => {
    const view = setup()
    const inlineFrame = view.getByTestId(tid.htmlPreviewFrame("a1")) as HTMLIFrameElement
    frameMessage(inlineFrame, { type: "alook-html-height", height: 2000, naturalHeight: 3450 })
    frameMessage(inlineFrame, { type: "alook-html-ready" })
    // Inline remains strictly capped at 2000px
    expect(inlineFrame.style.height).toBe("2000px")

    fireEvent.click(view.getByRole("button", { name: "View fullscreen" }))
    const modal = document.querySelector<HTMLElement>('[data-message-block-fullscreen="html"]')!
    const scroller = modal.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!
    const fsFrame = modal.querySelector("iframe") as HTMLIFrameElement
    expect(scroller.className).toContain("overflow-y-auto")
    expect(scroller.className).toContain("overscroll-y-contain")
    expect(scroller.className).toContain("[-webkit-overflow-scrolling:touch]")

    // Fullscreen lifts the 2000px cap to measured naturalHeight
    let currentWidth = 390
    Object.defineProperty(fsFrame, "clientWidth", { configurable: true, get: () => currentWidth })
    frameMessage(fsFrame, { type: "alook-html-height", height: 2000, naturalHeight: 3450 })
    expect(fsFrame.style.height).toBe("3450px")

    // Legacy cached frame fallback via alook-html-scroll expands when overflowing
    frameMessage(fsFrame, { type: "alook-html-scroll", scrollTop: 0, scrollHeight: 3820, clientHeight: 800 })
    expect(fsFrame.style.height).toBe("3820px")

    // Dynamic shrink updates fullscreen iframe height cleanly
    frameMessage(fsFrame, { type: "alook-html-height", height: 920 })
    expect(fsFrame.style.height).toBe("920px")

    // Rapid consecutive growth loop at unchanged width is halted after 4 consecutive growths
    const perfSpy = vi.spyOn(performance, "now")
    let now = 1000
    perfSpy.mockImplementation(() => now)
    for (const h of [1000, 1040, 1080, 1120, 1160, 1200, 1240]) {
      now += 16
      frameMessage(fsFrame, { type: "alook-html-height", height: h })
    }
    expect(fsFrame.style.height).toBe("1120px")

    // Viewport width change resets the loop breaker so reflowed height applies
    currentWidth = 1280
    now += 16
    frameMessage(fsFrame, { type: "alook-html-height", height: 2000, naturalHeight: 2640 })
    expect(fsFrame.style.height).toBe("2640px")
  })

  it("suppresses loading spinners on warm remounts and inline->fullscreen transitions, restores after 300ms stall, and clears on error/retry/account reset", () => {
    vi.useFakeTimers()
    let intersect: IntersectionObserverCallback | undefined
    vi.stubGlobal("IntersectionObserver", class {
      constructor(callback: IntersectionObserverCallback) { intersect = callback }
      observe() {}
      unobserve() {}
      disconnect() {}
    })
    const view = setup()
    const preview = view.getByTestId(tid.htmlPreview("a1"))
    // Cold load shows skeleton spinner immediately
    expect(view.getByRole("status", { name: "Loading preview…" })).toBeInTheDocument()

    act(() => intersect!([{ target: preview, isIntersecting: true } as unknown as IntersectionObserverEntry], {} as IntersectionObserver))
    const frame = view.getByTestId(tid.htmlPreviewFrame("a1")) as HTMLIFrameElement
    const url = frame.getAttribute("src")!
    frameMessage(frame, { type: "alook-html-ready" })
    frameMessage(frame, { type: "alook-html-theme-applied", colorScheme: "light" })
    expect(isKnownLoadedHtmlPreviewUrl(view.owner.queryClient, url)).toBe(true)

    // Inline -> Fullscreen transition suppresses fullscreen spinner while keeping opacity-0 until theme-applied
    fireEvent.click(view.getByRole("button", { name: "View fullscreen" }))
    const modal = document.querySelector<HTMLElement>('[data-message-block-fullscreen="html"]')!
    const fsFrame = modal.querySelector("iframe") as HTMLIFrameElement
    expect(modal.querySelector('[role="status"][aria-label="Loading preview…"]')).toBeNull()
    expect(fsFrame).toHaveClass("opacity-0")

    // If a warm load stalls past 300ms, the loading spinner gracefully appears
    act(() => { vi.advanceTimersByTime(300) })
    expect(modal.querySelector('[role="status"][aria-label="Loading preview…"]')).not.toBeNull()

    // Fullscreen ready clears spinner and keeps URL warm
    frameMessage(fsFrame, { type: "alook-html-ready" })
    frameMessage(fsFrame, { type: "alook-html-theme-applied", colorScheme: "light" })
    expect(modal.querySelector('[role="status"][aria-label="Loading preview…"]')).toBeNull()
    expect(fsFrame).not.toHaveClass("opacity-0")

    fireEvent.click(view.getByRole("button", { name: "Close" }))

    // Warm off-screen -> on-screen remount suppresses inline skeleton spinner
    act(() => intersect!([{ target: preview, isIntersecting: false } as unknown as IntersectionObserverEntry], {} as IntersectionObserver))
    act(() => intersect!([{ target: preview, isIntersecting: true } as unknown as IntersectionObserverEntry], {} as IntersectionObserver))
    expect(view.queryByRole("status", { name: "Loading preview…" })).toBeNull()

    // Timeout error forgets the warm URL so next load shows normal spinner
    act(() => { vi.advanceTimersByTime(15_000) })
    expect(isKnownLoadedHtmlPreviewUrl(view.owner.queryClient, url)).toBe(false)
    seedPreviewToken(view.owner, file, "", 1)
    fireEvent.click(view.getByRole("button", { name: "Retry" }))
    expect(view.getByRole("status", { name: "Loading preview…" })).toBeInTheDocument()

    const retriedFrame = view.getByTestId(tid.htmlPreviewFrame("a1")) as HTMLIFrameElement
    const retriedUrl = retriedFrame.getAttribute("src")!
    frameMessage(retriedFrame, { type: "alook-html-ready" })
    expect(isKnownLoadedHtmlPreviewUrl(view.owner.queryClient, retriedUrl)).toBe(true)

    // Account-cache reset hook invalidates known-loaded preview URLs immediately
    clearKnownLoadedHtmlPreviewUrls()
    expect(isKnownLoadedHtmlPreviewUrl(view.owner.queryClient, retriedUrl)).toBe(false)
  })

  it("isolates mobile touch taps and horizontal swipes inside HtmlAttachmentPreview while keeping outside text tappable", async () => {
    const view = setup(
      <MessageOverlayHostProvider>
        <Message
          m={{
            id: "m-html-touch",
            seq: 5,
            type: "chat",
            grouped: false,
            authorId: "u1",
            authorName: "Alice",
            authorAvatar: "A",
            createdAt: "2026-12-26T00:00:00.000Z",
            content: "Outside HTML text\n\n[alook-html-preview](a1)",
            attachments: [file],
          }}
          hoverCapable={false}
          onReply={vi.fn()}
          onReact={vi.fn()}
          onCopy={vi.fn()}
        />
      </MessageOverlayHostProvider>,
    )
    const preview = view.getByTestId(tid.htmlPreview("a1"))
    expect(preview).toHaveAttribute("data-base-ui-swipe-ignore", "x")
    fireEvent.pointerDown(preview, { pointerType: "touch", pointerId: 1, clientX: 50, clientY: 50, button: 0 })
    fireEvent.pointerUp(preview, { pointerType: "touch", pointerId: 1, clientX: 50, clientY: 50, button: 0 })
    fireEvent.click(preview, { clientX: 50, clientY: 50 })
    expect(screen.queryByRole("menu")).toBeNull()

    const outside = view.getByText("Outside HTML text")
    fireEvent.pointerDown(outside, { pointerType: "touch", pointerId: 2, clientX: 50, clientY: 20, button: 0 })
    fireEvent.pointerUp(outside, { pointerType: "touch", pointerId: 2, clientX: 50, clientY: 20, button: 0 })
    fireEvent.click(outside, { clientX: 50, clientY: 20 })
    expect(await screen.findByRole("menu")).toBeVisible()
  })

  it(
    "renders warm IDB/memory HTML via /_sandbox with 0 fetch/preview-token/spinner and aligns edge offsets",
    () => {
    clearHtmlPreviewSandboxUnavailable()
    const fetchMock = vi.fn(() => Promise.reject(new Error("unexpected network fetch")))
    vi.stubGlobal("fetch", fetchMock)
    const owner = createApplicationOwner("sandbox-warm-viewer")
    owners.push(owner)
    const cachedHtml = "<!doctype html><html><body><div class='al-card'>Instant</div></body></html>"
    writeHtmlPreviewMemorySource(owner.queryClient, file.id, cachedHtml)

    const view = render(
      <ApplicationOwnerProvider owner={owner}>
        <MessageBlockActionsContext value={true}>
          <HtmlAttachmentPreview attachment={file} />
        </MessageBlockActionsContext>
      </ApplicationOwnerProvider>,
    )

    const root = view.getByTestId(tid.htmlPreview(file.id))
    // Safe edge padding bleed applies to inline wrapper ONLY
    expect(root).toHaveClass("-mx-1", "w-[calc(100%+0.5rem)]", "max-w-none")
    // Warm source hit suppresses loading spinner immediately
    expect(view.queryByRole("status", { name: "Loading preview…" })).toBeNull()

    const frame = view.getByTestId(tid.htmlPreviewFrame(file.id)) as HTMLIFrameElement
    expect(frame).toHaveAttribute(
      "src",
      `http://preview.alook.page.localhost:3000/_sandbox?v=${HTML_PREVIEW_SANDBOX_VERSION}`,
    )
    expect(fetchMock).not.toHaveBeenCalled()

    const post = vi.spyOn(frame.contentWindow!, "postMessage")
    frameMessage(frame, { type: "alook-html-shell-ready" })
    expect(post).toHaveBeenCalledWith({ type: "alook-html-render", html: cachedHtml }, "*")
    frameMessage(frame, { type: "alook-html-ready" })
    frameMessage(frame, { type: "alook-html-theme-applied", colorScheme: "light" })
    expect(root).toHaveAttribute("data-html-preview-status", "ready")

    // Fullscreen modal keeps full width without inline -mx-1 offset
    fireEvent.click(view.getByRole("button", { name: "View fullscreen" }))
    const modal = document.querySelector<HTMLElement>('[data-message-block-fullscreen="html"]')!
    const fsFrame = modal.querySelector("iframe") as HTMLIFrameElement
    expect(fsFrame.parentElement?.className).not.toContain("-mx-1")
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it(
    "isolates per-attachment loading spinners in sandboxMode so cold Attachment B shows aligned spinner after A loads",
    async () => {
    clearHtmlPreviewSandboxUnavailable()
    const htmlA = "<!doctype html><html><body><p>A</p></body></html>"
    let resolveB!: (value: Response) => void
    const pendingB = new Promise<Response>((resolve) => { resolveB = resolve })
    const fileA = { ...file, id: "a-iso-1", url: "/api/community/channels/c1/attachments/a-iso-1" }
    const fileB = { ...file, id: "a-iso-2", url: "/api/community/channels/c1/attachments/a-iso-2" }
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      if (String(input) === fileA.url) return Promise.resolve(new Response(htmlA, { status: 200 }))
      return pendingB
    })
    vi.stubGlobal("fetch", fetchMock)

    const owner = createApplicationOwner("sandbox-isolation-viewer")
    owners.push(owner)
    const viewA = render(
      <ApplicationOwnerProvider owner={owner}>
        <MessageBlockActionsContext value={true}>
          <HtmlAttachmentPreview attachment={fileA} />
        </MessageBlockActionsContext>
      </ApplicationOwnerProvider>,
    )
    const frameA = viewA.getByTestId(tid.htmlPreviewFrame(fileA.id)) as HTMLIFrameElement
    frameMessage(frameA, { type: "alook-html-shell-ready" })
    await waitFor(() => { expect(fetchMock).toHaveBeenCalledWith(fileA.url, expect.anything()) })
    frameMessage(frameA, { type: "alook-html-ready" })
    frameMessage(frameA, { type: "alook-html-theme-applied", colorScheme: "light" })
    expect(viewA.getByTestId(tid.htmlPreview(fileA.id))).toHaveAttribute("data-html-preview-status", "ready")

    // Mounting cold Attachment B under the same owner & shared /_sandbox URL must still show its aligned spinner
    const viewB = render(
      <ApplicationOwnerProvider owner={owner}>
        <MessageBlockActionsContext value={true}>
          <HtmlAttachmentPreview attachment={fileB} />
        </MessageBlockActionsContext>
      </ApplicationOwnerProvider>,
    )
    const spinnerB = viewB.container.querySelector('[role="status"][aria-label="Loading preview…"]')
    expect(spinnerB).not.toBeNull()
    expect(spinnerB).toHaveClass("inset-x-1")

    // Retrying Attachment A after error must not perturb Attachment B
    frameMessage(frameA, { type: "alook-html-render-error", error: "fail" })
    expect(viewA.container.querySelector('[role="alert"]')).toHaveClass("mx-1")
    expect(viewB.container.querySelector('[role="status"][aria-label="Loading preview…"]')).not.toBeNull()
    fireEvent.click(viewA.getByRole("button", { name: "Retry" }))
    expect(viewB.container.querySelector('[role="status"][aria-label="Loading preview…"]')).not.toBeNull()

    resolveB(new Response("<!doctype html><html><body><p>B</p></body></html>", { status: 200 }))
    viewA.unmount()
    viewB.unmount()
  })

  it(
    "handles /_sandbox errors, propagates N->N+1 fallback cooldown to siblings, and recovers after TTL or Retry",
    async () => {
    clearHtmlPreviewSandboxUnavailable()
    const rawHtml = "<!doctype html><html><body><p>Fallback</p></body></html>"
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/preview-token")) {
        return new Response(
          JSON.stringify({
            previewUrl: "https://preview.alook.page/_att/fallback_tok.sig",
            origin: "https://preview.alook.page",
            expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_CONTRACT_VERSION),
            },
          },
        )
      }
      return new Response(rawHtml, { status: 200, headers: { "Content-Type": "text/html" } })
    })
    vi.stubGlobal("fetch", fetchMock)

    const owner = createApplicationOwner("sandbox-error-viewer")
    owners.push(owner)
    writeHtmlPreviewMemorySource(owner.queryClient, file.id, rawHtml)
    const view = render(
      <ApplicationOwnerProvider owner={owner}>
        <MessageBlockActionsContext value={true}>
          <HtmlAttachmentPreview attachment={file} />
        </MessageBlockActionsContext>
      </ApplicationOwnerProvider>,
    )
    const frame = view.getByTestId(tid.htmlPreviewFrame(file.id)) as HTMLIFrameElement
    frameMessage(frame, { type: "alook-html-render-error", error: "Use content height" })
    const alert = view.getByRole("alert")
    expect(alert).toHaveTextContent("Preview didn't finish loading.")
    expect(alert).toHaveClass("mx-1")
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes("/preview-token"))).toBe(false)
    fireEvent.click(view.getByRole("button", { name: "Retry" }))
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(file.url, expect.objectContaining({ credentials: "include" }))
    })
    view.unmount()

    // Rolling deploy N -> N+1 fallback when /_sandbox loads without emitting alook-html-shell-ready
    vi.useFakeTimers()
    const fbOwner = createApplicationOwner("sandbox-fallback-viewer")
    owners.push(fbOwner)
    const fbFile = { ...file, id: "a-fallback", url: "/api/community/channels/c1/attachments/a-fallback" }
    writeHtmlPreviewMemorySource(fbOwner.queryClient, fbFile.id, rawHtml)
    const fbView = render(
      <ApplicationOwnerProvider owner={fbOwner}>
        <MessageBlockActionsContext value={true}>
          <HtmlAttachmentPreview attachment={fbFile} />
        </MessageBlockActionsContext>
      </ApplicationOwnerProvider>,
    )
    const fbFrame = fbView.getByTestId(tid.htmlPreviewFrame(fbFile.id)) as HTMLIFrameElement
    const fbPost = vi.spyOn(fbFrame.contentWindow!, "postMessage")
    fireEvent.load(fbFrame)
    expect(fbPost).toHaveBeenCalledWith({ type: "alook-html-shell-ping" }, "*")
    await act(async () => { await vi.advanceTimersByTimeAsync(650) })
    expect(fbView.getByTestId(tid.htmlPreviewFrame(fbFile.id))).toHaveAttribute(
      "src",
      "https://preview.alook.page/_att/fallback_tok.sig",
    )

    // Sibling preview mounts during cooldown and routes straight to /preview-token with 0 raw HTML fetch & 0 stall
    fetchMock.mockClear()
    const siblingFile = { ...file, id: "a-sibling", url: "/api/community/channels/c1/attachments/a-sibling" }
    const siblingView = render(
      <ApplicationOwnerProvider owner={fbOwner}>
        <MessageBlockActionsContext value={true}>
          <HtmlAttachmentPreview attachment={siblingFile} />
        </MessageBlockActionsContext>
      </ApplicationOwnerProvider>,
    )
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(siblingView.getByTestId(tid.htmlPreviewFrame(siblingFile.id))).toHaveAttribute(
      "src",
      "https://preview.alook.page/_att/fallback_tok.sig",
    )
    expect(fetchMock.mock.calls.some(([u]) => String(u) === siblingFile.url)).toBe(false)

    // Manual Retry clears cooldown and re-attempts /_sandbox immediately
    await act(async () => { await vi.advanceTimersByTimeAsync(15_100) })
    expect(siblingView.container.querySelector('[role="alert"]')).toHaveClass("mx-1")
    const siblingRetry = Array.from(siblingView.container.querySelectorAll("button"))
      .find((b) => b.textContent === "Retry")!
    fireEvent.click(siblingRetry)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(siblingView.getByTestId(tid.htmlPreviewFrame(siblingFile.id))).toHaveAttribute(
      "src",
      `http://preview.alook.page.localhost:3000/_sandbox?v=${HTML_PREVIEW_SANDBOX_VERSION}`,
    )
    fbView.unmount()
    siblingView.unmount()

    // Cooldown also auto-expires after HTML_PREVIEW_SANDBOX_COOLDOWN_MS
    htmlPreviewPolicy.markHtmlPreviewSandboxUnavailable("http://preview.alook.page.localhost:3000")
    await act(async () => { await vi.advanceTimersByTimeAsync(HTML_PREVIEW_SANDBOX_COOLDOWN_MS + 10) })
    const recoveredFile = { ...file, id: "a-recovered", url: "/api/community/channels/c1/attachments/a-recovered" }
    const recoveredView = render(
      <ApplicationOwnerProvider owner={fbOwner}>
        <MessageBlockActionsContext value={true}>
          <HtmlAttachmentPreview attachment={recoveredFile} />
        </MessageBlockActionsContext>
      </ApplicationOwnerProvider>,
    )
    expect(recoveredView.getByTestId(tid.htmlPreviewFrame(recoveredFile.id))).toHaveAttribute(
      "src",
      `http://preview.alook.page.localhost:3000/_sandbox?v=${HTML_PREVIEW_SANDBOX_VERSION}`,
    )
    recoveredView.unmount()
    clearHtmlPreviewSandboxUnavailable()
  })

  it("keeps >2 MiB HTML on /_sandbox with 0 Worker fallback and omits View source on blank URL", async () => {
    vi.useFakeTimers()
    clearHtmlPreviewSandboxUnavailable()
    const tokenSpy = vi.fn()
    const rawHtml = `<!doctype html><html><body><p>${"x".repeat(64)}</p></body></html>`
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes("/preview-token")) {
        tokenSpy(url)
        return new Response(JSON.stringify({ error: "HTML exceeds the preview limit" }), { status: 422 })
      }
      return new Response(rawHtml, { status: 200, headers: { "content-type": "text/html" } })
    }))

    // Even with sandbox cooldown active for <=2 MiB siblings, >2 MiB stays on /_sandbox and never hits Worker
    htmlPreviewPolicy.markHtmlPreviewSandboxUnavailable("http://preview.alook.page.localhost:3000")
    const owner = createApplicationOwner("large-html-viewer")
    owners.push(owner)
    const largeFile = {
      ...file,
      id: "a-large",
      name: "large-report.html",
      size: "3.0 MB",
      sizeBytes: 3 * 1024 * 1024,
      url: "/api/community/channels/c1/attachments/a-large",
    }
    const openPane = vi.fn()
    const view = render(
      <ApplicationOwnerProvider owner={owner}>
        <DesktopPaneContext value={openPane}>
          <MessageBlockActionsContext value={true}>
            <HtmlAttachmentPreview attachment={largeFile} />
          </MessageBlockActionsContext>
        </DesktopPaneContext>
      </ApplicationOwnerProvider>,
    )
    const frame = view.getByTestId(tid.htmlPreviewFrame(largeFile.id)) as HTMLIFrameElement
    expect(frame).toHaveAttribute(
      "src",
      `http://preview.alook.page.localhost:3000/_sandbox?v=${HTML_PREVIEW_SANDBOX_VERSION}`,
    )

    fireEvent.load(frame)
    await act(async () => { await vi.advanceTimersByTimeAsync(650) })
    expect(tokenSpy).not.toHaveBeenCalled()
    expect(view.getByRole("alert")).toHaveTextContent("Preview didn't finish loading.")
    expect(view.getByRole("button", { name: "Retry" })).toBeInTheDocument()
    fireEvent.click(view.getByRole("button", { name: "View source" }))
    expect(openPane).toHaveBeenCalledWith(expect.objectContaining({
      key: `attachment:${largeFile.id}:source`,
      title: largeFile.name,
      icon: "code",
    }))
    view.unmount()

    // Blank attachment URL omits View source button on error
    const blankView = render(
      <ApplicationOwnerProvider owner={owner}>
        <MessageBlockActionsContext value={true}>
          <HtmlAttachmentPreview attachment={{ ...largeFile, id: "a-blank-url", url: "" }} />
        </MessageBlockActionsContext>
      </ApplicationOwnerProvider>,
    )
    expect(blankView.getByRole("alert")).toHaveTextContent("Preview didn't finish loading.")
    expect(blankView.queryByRole("button", { name: "View source" })).toBeNull()
    blankView.unmount()
    clearHtmlPreviewSandboxUnavailable()
  })

  it(
    "renders sidepanel HtmlSourceView with zero dividers, 512 KB cap, 2s Copy reset/failure, and Download status",
    async () => {
    vi.useFakeTimers()
    clearHtmlPreviewSandboxUnavailable()
    const oversizedHtml = `<p>${"z".repeat(htmlPreviewPolicy.MAX_HTML_SOURCE_PREVIEW_BYTES + 256)}</p>`
    const fetchMock = vi.fn(async () => new Response(oversizedHtml, { status: 200 }))
    vi.stubGlobal("fetch", fetchMock)
    const owner = createApplicationOwner("source-pane-viewer")
    owners.push(owner)
    const largeFile = {
      ...file,
      id: "a-source-pane",
      name: "huge.html",
      size: "3.0 MB",
      sizeBytes: 3 * 1024 * 1024,
      url: "/api/community/channels/c1/attachments/a-source-pane",
    }
    const openPane = vi.fn()
    const hostView = render(
      <ApplicationOwnerProvider owner={owner}>
        <DesktopPaneContext value={openPane}>
          <MessageBlockActionsContext value={true}>
            <HtmlAttachmentPreview attachment={largeFile} />
          </MessageBlockActionsContext>
        </DesktopPaneContext>
      </ApplicationOwnerProvider>,
    )
    const frame = hostView.getByTestId(tid.htmlPreviewFrame(largeFile.id)) as HTMLIFrameElement
    fireEvent.load(frame)
    await act(async () => { await vi.advanceTimersByTimeAsync(650) })
    fireEvent.click(hostView.getByRole("button", { name: "View source" }))
    const paneEntry = openPane.mock.calls[0]?.[0] as { body: React.ReactElement }
    const paneView = render(
      <ApplicationOwnerProvider owner={owner}>{paneEntry.body}</ApplicationOwnerProvider>,
    )

    // Zero horizontal divider lines inside HtmlSourceView (P0-1)
    expect(paneView.container.querySelector("hr")).toBeNull()
    for (const el of Array.from(paneView.container.querySelectorAll("*"))) {
      expect(el.getAttribute("class") ?? "").not.toMatch(/\b(border-b|border-t|divide-y)\b/)
    }

    // Oversized initialSource is truncated to 512 KB with notice (P1-2)
    expect(paneView.getByRole("status")).toHaveTextContent("Showing the first 512 KB.")
    expect(paneView.container.querySelector("pre")?.textContent?.length)
      .toBe(htmlPreviewPolicy.MAX_HTML_SOURCE_PREVIEW_BYTES)

    // Copy resets after 2s and surfaces Retry copy on clipboard rejection (P1-3)
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("denied"))
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true })
    fireEvent.click(paneView.getByRole("button", { name: "Copy" }))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(paneView.getByRole("button", { name: "Copied" })).toBeInTheDocument()
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
    expect(paneView.getByRole("button", { name: "Copy" })).toBeInTheDocument()
    fireEvent.click(paneView.getByRole("button", { name: "Copy" }))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(paneView.getByRole("button", { name: "Retry copy" })).toBeInTheDocument()
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
    expect(paneView.getByRole("button", { name: "Copy" })).toBeInTheDocument()

    // Download shows Cancel while in-flight and cancels cleanly (P2-3)
    let resolveDownload!: (res: Response) => void
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveDownload = resolve }))
    fireEvent.click(paneView.getByRole("button", { name: "Download" }))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    fireEvent.click(paneView.getByRole("button", { name: "Cancel" }))
    resolveDownload(new Response(oversizedHtml, { status: 200 }))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(paneView.getByRole("button", { name: "Download" })).toBeInTheDocument()

    // Unmounting while a clipboard write is pending ignores late rejections cleanly
    let rejectLateCopy!: (err: Error) => void
    writeText.mockImplementationOnce(() => new Promise<void>((_res, rej) => { rejectLateCopy = rej }))
    fireEvent.click(paneView.getByRole("button", { name: "Copy" }))
    paneView.unmount()
    rejectLateCopy(new Error("late failure"))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    hostView.unmount()
  })

  it("puts modal Copy/Download in toolbarControls, shows Retry spinner in-flight, and handles 401", async () => {
    vi.useFakeTimers()
    clearHtmlPreviewSandboxUnavailable()
    const invalidVhHtml = "<!doctype html><style>body{height:100vh}</style><p>vh source</p>"
    let resolveRetry!: (res: Response) => void
    let calls = 0
    const rawFile = {
      ...file,
      id: "a-vh-modal",
      name: "vh-report.html",
      size: "3.0 MB",
      sizeBytes: 3 * 1024 * 1024,
      url: "/api/community/channels/c1/attachments/a-vh-modal",
    }
    vi.stubGlobal("fetch", vi.fn(async () => {
      calls += 1
      if (calls <= 2) return new Response("err", { status: 500 })
      return new Promise<Response>((resolve) => { resolveRetry = resolve })
    }))
    const owner = createApplicationOwner("modal-source-viewer")
    owners.push(owner)
    const webView = render(
      <ApplicationOwnerProvider owner={owner}>
        <MessageBlockActionsContext value={true}>
          <HtmlAttachmentPreview attachment={rawFile} />
        </MessageBlockActionsContext>
      </ApplicationOwnerProvider>,
    )
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    fireEvent.click(webView.getByRole("button", { name: "View source" }))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })

    // Source fetch failure uses distinct copy and places Download inside modal toolbar (P1-1, P2-3)
    const toolbar = document.querySelector('[role="toolbar"]')!
    expect(toolbar).not.toBeNull()
    expect(toolbar.textContent).toContain("Download")
    const alerts = Array.from(document.querySelectorAll('[role="alert"]'))
    expect(alerts.some((node) => node.textContent?.includes("Couldn't load the HTML source."))).toBe(true)

    // Clicking Retry transitions to loading spinner while refetch is in-flight (P1-4)
    const sourceRetry = Array.from(document.querySelectorAll("button"))
      .filter((btn) => btn.textContent === "Retry")
    fireEvent.click(sourceRetry[sourceRetry.length - 1]!)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(document.querySelector('[data-message-block-fullscreen="code"] [role="status"]')).not.toBeNull()

    // Resolving Retry renders source and mounts Copy inside the same modal toolbar (no Close overlap)
    resolveRetry(new Response(invalidVhHtml, { status: 200, headers: { "content-type": "text/html" } }))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(document.querySelector("pre")?.textContent).toBe(invalidVhHtml)
    expect(toolbar.textContent).toContain("Copy")
    expect(toolbar.textContent).toContain("Download")
    webView.unmount()

    // 401 while fetching raw source invalidates application authentication
    const authOwner = createApplicationOwner("source-401-viewer")
    owners.push(authOwner)
    let authCalls = 0
    vi.stubGlobal("fetch", vi.fn(async () => {
      authCalls += 1
      return authCalls === 1
        ? new Response("err", { status: 500 })
        : new Response("unauthorized", { status: 401 })
    }))
    const authView = render(
      <ApplicationOwnerProvider owner={authOwner}>
        <MessageBlockActionsContext value={true}>
          <HtmlAttachmentPreview attachment={{ ...rawFile, id: "a-auth-401" }} />
        </MessageBlockActionsContext>
      </ApplicationOwnerProvider>,
    )
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    fireEvent.click(authView.getByRole("button", { name: "View source" }))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(authOwner.lifecycle.get().active).toBe(false)
    authView.unmount()
  })

  it("offers View source from Desktop side panel HtmlPaneDocument on error", async () => {
    vi.useFakeTimers()
    clearHtmlPreviewSandboxUnavailable()
    await import("./annotate-sidepanel-shell")
    const rawHtml = "<!doctype html><html><body><p>pane doc</p></body></html>"
    vi.stubGlobal("fetch", vi.fn(async () => new Response(rawHtml, { status: 200 })))
    const paneOwner = createApplicationOwner("large-pane-viewer")
    owners.push(paneOwner)
    const paneOpenSpy = vi.fn()
    const paneFile = {
      ...file,
      id: "a-pane-large",
      name: "pane-report.html",
      size: "3.0 MB",
      sizeBytes: 3 * 1024 * 1024,
      url: "/api/community/channels/c1/attachments/a-pane-large",
    }
    const inlineHost = render(
      <ApplicationOwnerProvider owner={paneOwner}>
        <DesktopPaneContext value={paneOpenSpy}>
          <MessageBlockActionsContext value={true}>
            <HtmlAttachmentPreview attachment={paneFile} />
          </MessageBlockActionsContext>
        </DesktopPaneContext>
      </ApplicationOwnerProvider>,
    )
    const inlineFrame = inlineHost.getByTestId(tid.htmlPreviewFrame(paneFile.id)) as HTMLIFrameElement
    frameMessage(inlineFrame, { type: "alook-html-shell-ready" })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    frameMessage(inlineFrame, { type: "alook-html-ready" })
    frameMessage(inlineFrame, { type: "alook-html-theme-applied", colorScheme: "light" })
    fireEvent.click(inlineHost.getByRole("button", { name: "Open in side panel" }))
    const sidePaneBody = (paneOpenSpy.mock.calls[0]?.[0] as { body: React.ReactElement }).body
    const sidePaneView = render(
      <ApplicationOwnerProvider owner={paneOwner}>
        <DesktopPaneContext value={paneOpenSpy}>{sidePaneBody}</DesktopPaneContext>
      </ApplicationOwnerProvider>,
    )
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    const sideFrame = sidePaneView.container.querySelector("iframe") as HTMLIFrameElement
    fireEvent.load(sideFrame)
    await act(async () => { await vi.advanceTimersByTimeAsync(650) })
    fireEvent.click(sidePaneView.getByRole("button", { name: "View source" }))
    expect(paneOpenSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      key: `attachment:${paneFile.id}:source`,
      title: paneFile.name,
      icon: "code",
    }))
    sidePaneView.unmount()
    inlineHost.unmount()
  })

  it("preserves ready status and mounted iframe with 0 skeleton flashes across retained channel hide/revisit", async () => {
    const { ConversationPresentationContext } = await import("@/contexts/view-activity")
    clearHtmlPreviewSandboxUnavailable()
    const html = "<!doctype html><html><body><p>Retained preview</p></body></html>"
    vi.stubGlobal("fetch", vi.fn(async () => new Response(html, { status: 200 })))

    const callbacks = new Map<Element, (entries: IntersectionObserverEntry[]) => void>()
    class MockIntersectionObserver {
      private cb: IntersectionObserverCallback
      constructor(cb: IntersectionObserverCallback) { this.cb = cb }
      observe(target: Element) {
        const observer = this as unknown as IntersectionObserver
        callbacks.set(target, (entries) => this.cb(entries, observer))
        this.cb([{ target, isIntersecting: true } as IntersectionObserverEntry], observer)
      }
      unobserve(target: Element) { callbacks.delete(target) }
      disconnect() { callbacks.clear() }
      takeRecords() { return [] }
      root = null
      rootMargin = ""
      thresholds = []
    }
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver)

    const owner = createApplicationOwner("retained-preview-viewer")
    owners.push(owner)
    const previewFile = { ...file, id: "a-retained-1", url: "/api/community/channels/c1/attachments/a-retained-1" }
    const renderView = (presented: boolean) => (
      <ApplicationOwnerProvider owner={owner}>
        <ConversationPresentationContext value={presented}>
          <MessageBlockActionsContext value={true}>
            <HtmlAttachmentPreview attachment={previewFile} />
          </MessageBlockActionsContext>
        </ConversationPresentationContext>
      </ApplicationOwnerProvider>
    )
    const view = render(renderView(true))
    const host = view.getByTestId(tid.htmlPreview(previewFile.id))
    const initialFrame = view.getByTestId(tid.htmlPreviewFrame(previewFile.id)) as HTMLIFrameElement
    frameMessage(initialFrame, { type: "alook-html-shell-ready" })
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledWith(previewFile.url, expect.anything()))
    frameMessage(initialFrame, { type: "alook-html-ready" })
    frameMessage(initialFrame, { type: "alook-html-theme-applied", colorScheme: "light" })
    expect(host).toHaveAttribute("data-html-preview-status", "ready")

    // Switching away hides the retained channel pane (presented=false) and IntersectionObserver fires isIntersecting=false
    view.rerender(renderView(false))
    act(() => {
      callbacks.get(host)?.([
        { target: host, isIntersecting: false } as unknown as IntersectionObserverEntry,
      ])
    })
    expect(host).toHaveAttribute("data-html-preview-status", "ready")
    expect(host.querySelector('[data-slot="skeleton"]')).toBeNull()
    expect(view.getByTestId(tid.htmlPreviewFrame(previewFile.id))).toBe(initialFrame)

    // Revisiting the retained channel keeps the exact iframe node with 0 loading flashes and 0 skeleton nodes
    view.rerender(renderView(true))
    act(() => {
      callbacks.get(host)?.([
        { target: host, isIntersecting: true } as unknown as IntersectionObserverEntry,
      ])
    })
    expect(host).toHaveAttribute("data-html-preview-status", "ready")
    expect(host.querySelector('[data-slot="skeleton"]')).toBeNull()
    expect(view.getByTestId(tid.htmlPreviewFrame(previewFile.id))).toBe(initialFrame)
    view.unmount()

    // Non-retained remount from warm memory cache reports honest "loading" status while deferring skeleton spinner
    const warmView = render(renderView(true))
    const warmHost = warmView.getByTestId(tid.htmlPreview(previewFile.id))
    expect(warmHost).toHaveAttribute("data-html-preview-status", "loading")
    expect(warmHost.querySelector('[data-slot="skeleton"]')).toBeNull()
    const warmFrame = warmView.getByTestId(tid.htmlPreviewFrame(previewFile.id)) as HTMLIFrameElement
    frameMessage(warmFrame, { type: "alook-html-shell-ready" })
    frameMessage(warmFrame, { type: "alook-html-ready" })
    frameMessage(warmFrame, { type: "alook-html-theme-applied", colorScheme: "light" })
    expect(warmHost).toHaveAttribute("data-html-preview-status", "ready")
    warmView.unmount()
  })
})
