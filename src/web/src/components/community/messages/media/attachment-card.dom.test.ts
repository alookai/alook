import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import React, { createElement, type PropsWithChildren, type ReactElement } from "react"
import { act, fireEvent, render as rtlRawRender, screen, waitFor } from "@/test/react-dom-harness"
import { renderCommunity as rtlRender } from "@/test/community-owner-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { resetHoverTooltipWarmupForTests } from "@/hooks/use-hover-tooltip-delay"
import { writeCommunityProfilePatches } from "@/lib/community/social/profile-seed"
import { ShareImageRenderContext } from "@/components/remote-image/share-image-context"
import { afterEach, describe, expect, it, vi } from "vitest"
import * as analyticsFoundation from "@/lib/analytics-foundation"
import { AttachmentCard } from "./attachment-card"
import type { FileAttachment } from "@/lib/community/models/message"
import { SESSION_ACCOUNT_HEADER } from "@/lib/session-account"

vi.mock("@/hooks/use-hover-capable", () => ({
  useHoverCapable: () => true,
}))

const rtlContainer = document.createElement("div")
function render(element: ReactElement) {
  return rtlRender(element, { container: rtlContainer, baseElement: rtlContainer })
}

function attachment(overrides: Partial<FileAttachment> = {}): FileAttachment {
  return {
    kind: "file",
    name: "notes.md",
    url: "/attachments/a1",
    contentType: "text/markdown",
    sizeBytes: 128,
    size: "128 B",
    ...overrides,
  }
}

describe("AttachmentCard", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("opens previewable text through the shared preview handler", () => {
    const onPreview = vi.fn()
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(React.createElement(AttachmentCard, {
        attachment: attachment(),
        onPreview,
      }))
    })
    const button = renderer!.getByRole("button")
    expect(button).toHaveAttribute("data-attachment-category", "text")
    expect(button).toHaveAttribute("aria-label", "Preview notes.md, 128 B")
    fireEvent.click(button)
    expect(onPreview).toHaveBeenCalledWith(attachment())
  })

  it("downloads unsupported files through the shared owner and preserves the original filename", async () => {
    const onPreview = vi.fn()
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined)
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("bytes")))
    const OriginalURL = globalThis.URL
    vi.stubGlobal("URL", class extends OriginalURL {
      static override createObjectURL = vi.fn(() => "blob:file")
      static override revokeObjectURL = vi.fn()
    })
    const archive = attachment({ name: "report-€.zip", contentType: "application/zip" })
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(React.createElement(AttachmentCard, {
        attachment: archive,
        onPreview,
      }))
    })
    const button = renderer!.getByRole("button")
    expect(button).toHaveAttribute("data-attachment-category", "archive")
    expect(button).toHaveAttribute("aria-label", "Download report-€.zip, 128 B")
    await act(async () => {
      fireEvent.click(button)
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    await waitFor(() => expect(renderer!.getByRole("status")).toHaveTextContent("Download started"), { container: rtlContainer })
    expect(fetch).toHaveBeenCalledWith("/attachments/a1", {
      credentials: "same-origin",
      signal: expect.any(AbortSignal),
      headers: { [SESSION_ACCOUNT_HEADER]: "viewer" },
    })
    expect(anchorClick).toHaveBeenCalledOnce()
    expect(anchorClick.mock.contexts[0]).toMatchObject({ href: "blob:file", download: "report-€.zip" })
    expect(onPreview).not.toHaveBeenCalled()
    expect(renderer!.getByRole("status")).toHaveTextContent("Download started")
  })

  it("opens a PDF through the shared preview handler", () => {
    const onPreview = vi.fn()
    const pdf = attachment({ name: "report-€.pdf", contentType: "application/pdf" })
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(React.createElement(AttachmentCard, {
        attachment: pdf,
        onPreview,
      }))
    })

    const button = renderer!.getByRole("button")
    expect(button).toHaveAttribute("data-attachment-category", "pdf")
    expect(button).toHaveAttribute("aria-label", "Preview report-€.pdf, 128 B")
    fireEvent.click(button)
    expect(onPreview).toHaveBeenCalledWith(pdf)
  })

  it("downloads oversized text and PDF attachments directly instead of opening a preview_unavailable sheet", () => {
    const onPreview = vi.fn()
    const oversizedMd = attachment({
      name: "huge.md",
      contentType: "text/markdown",
      sizeBytes: 1024 * 1024 + 1,
      size: "1.0 MB",
    })
    const oversizedPdf = attachment({
      name: "huge.pdf",
      contentType: "application/pdf",
      sizeBytes: 10 * 1024 * 1024 + 1,
      size: "10.0 MB",
    })
    const maxAllowedMd = attachment({
      name: "exact.md",
      contentType: "text/markdown",
      sizeBytes: 1024 * 1024,
      size: "1.0 MB",
    })

    const view = render(React.createElement(AttachmentCard, { attachment: oversizedMd, onPreview }))
    expect(view.getByRole("button")).toHaveAttribute("aria-label", "Download huge.md, 1.0 MB")

    view.rerender(React.createElement(AttachmentCard, { attachment: oversizedPdf, onPreview }))
    expect(view.getByRole("button")).toHaveAttribute("aria-label", "Download huge.pdf, 10.0 MB")

    view.rerender(React.createElement(AttachmentCard, { attachment: maxAllowedMd, onPreview }))
    const exactBtn = view.getByRole("button")
    expect(exactBtn).toHaveAttribute("aria-label", "Preview exact.md, 1.0 MB")
    fireEvent.click(exactBtn)
    expect(onPreview).toHaveBeenCalledWith(maxAllowedMd)
  })

  it.each([
    ["source.ts", "application/octet-stream", "code"],
    ["unsafe.svg", "image/svg+xml", "code"],
  ])("opens %s through the source preview instead of download", (name, contentType, category) => {
    const onPreview = vi.fn()
    const source = attachment({ name, contentType })
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(React.createElement(AttachmentCard, {
        attachment: source,
        onPreview,
      }))
    })
    const button = renderer!.getByRole("button")
    expect(button).toHaveAttribute("data-attachment-category", category)
    expect(button).toHaveAttribute("aria-label", `Preview ${name}, 128 B`)
    fireEvent.click(button)
    expect(onPreview).toHaveBeenCalledWith(source)
  })

  it.each([
    ["voice.mp3", "audio/mpeg", "audio"],
    ["clip.webm", "application/octet-stream", "video"],
  ])("delegates %s to the shared %s media block", (name, contentType, mediaKind) => {
    const file = attachment({ name, contentType })
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(React.createElement(AttachmentCard, {
        attachment: file,
      }))
    })

    expect(renderer!.getByTestId(`community-media-block-${name}`))
      .toHaveAttribute("data-media-kind", mediaKind)
    expect(renderer!.queryAllByTestId(`community-attachment-card-${name}`)).toHaveLength(0)
  })

  it("does not let a media-looking filename override a specific non-media MIME", () => {
    const pdf = attachment({ name: "document.mp4", contentType: "application/pdf" })
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(React.createElement(AttachmentCard, {
        attachment: pdf,
      }))
    })

    expect(renderer!.getByTestId("community-attachment-card-document.mp4"))
      .toHaveAttribute("data-attachment-category", "pdf")
    expect(renderer!.queryAllByTestId("community-media-block-document.mp4")).toHaveLength(0)
  })

  it("shares one in-flight state and operation across two rendered surfaces", async () => {
    let streamController!: ReadableStreamDefaultController<Uint8Array>
    const stream = new ReadableStream<Uint8Array>({ start(controller) { streamController = controller } })
    const fetchMock = vi.fn().mockResolvedValue(new Response(stream))
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined)
    vi.stubGlobal("fetch", fetchMock)
    const OriginalURL = globalThis.URL
    vi.stubGlobal("URL", class extends OriginalURL {
      static override createObjectURL = vi.fn(() => "blob:file")
      static override revokeObjectURL = vi.fn()
    })
    const pdf = attachment({ name: "report.pdf", contentType: "application/pdf" })
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(React.createElement(React.Fragment, null,
        React.createElement(AttachmentCard, { attachment: pdf }),
        React.createElement(AttachmentCard, { attachment: pdf }),
      ))
    })

    const buttons = renderer!.getAllByRole("button")
    act(() => {
      fireEvent.click(buttons[0]!)
      fireEvent.click(buttons[1]!)
    })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(renderer!.getAllByRole("status").map((node) => node.textContent))
      .toEqual(["Downloading…", "Downloading…"])
    expect(renderer!.getAllByRole("button").every((button) => !(button as HTMLButtonElement).disabled))
      .toBe(true)
    await Promise.resolve()
    expect(fetchMock).toHaveBeenCalledOnce()

    await act(async () => {
      streamController.enqueue(new TextEncoder().encode("complete"))
      streamController.close()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    await waitFor(() => expect(renderer!.getAllByRole("status").map((node) => node.textContent))
      .toEqual(["Download started", "Download started"]), { container: rtlContainer })
    expect(anchorClick).toHaveBeenCalledOnce()
    expect(renderer!.getAllByRole("status").map((node) => node.textContent))
      .toEqual(["Download started", "Download started"])
  })

  it("renders a lightweight poster card with 0 <video> tags and exact aspect ratio when thumbnailUrl is present", () => {
    const videoFile = attachment({
      name: "launch.mp4",
      url: "/api/community/channels/c1/attachments/v1",
      contentType: "application/octet-stream",
      thumbnailUrl: "/api/community/channels/c1/attachments/v1/thumbnail",
      width: 1280,
      height: 720,
    })

    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(React.createElement(AttachmentCard, { attachment: videoFile }))
    })

    const card = renderer!.getByTestId("community-media-block-launch.mp4")
    expect(card).toHaveAttribute("data-video-poster-card")
    expect(card.style.aspectRatio).toBe("1280/720")
    expect(card.querySelectorAll("video")).toHaveLength(0)
    const img = card.querySelector("img")!
    expect(img.getAttribute("src")).toBe(videoFile.thumbnailUrl)

    // Poster load error must hide the broken img without leaving an unlabeled focusable Retry button behind Play
    act(() => { fireEvent.error(img) })
    expect(card.querySelector("img")).toBeNull()
    const focusableButtons = card.querySelectorAll("button")
    expect(focusableButtons).toHaveLength(1)
    expect(focusableButtons[0]?.getAttribute("aria-label")).toBe("Play video launch.mp4")
  })

  it("measures poster paint via fresh PerformanceResourceTiming and rejects stale/offscreen noise", () => {
    let nowMs = 1_000
    vi.spyOn(analyticsFoundation, "analyticsNowMs").mockImplementation(() => nowMs)
    const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => undefined)
    const freshEntry = {
      startTime: 1_002,
      responseEnd: 1_016,
      duration: 14,
      transferSize: 0,
      decodedBodySize: 8192,
    } as unknown as PerformanceEntry
    const perfSpy = vi.spyOn(performance, "getEntriesByName").mockReturnValue([freshEntry])
    const videoFile = attachment({
      name: "cached-poster.mp4",
      url: "/api/community/channels/c1/attachments/v2",
      contentType: "video/mp4",
      thumbnailUrl: "https://cdn.example/poster.jpg",
      width: 1280,
      height: 720,
    })

    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(React.createElement(AttachmentCard, { attachment: videoFile }))
    })
    const img = renderer!.getByTestId("community-media-block-cached-poster.mp4").querySelector("img")!
    act(() => {
      fireEvent.load(img)
      fireEvent.load(img)
    })
    expect(perfSpy).toHaveBeenCalledTimes(1)
    expect(perfSpy).toHaveBeenCalledWith(videoFile.thumbnailUrl, "resource")
    expect(trackSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      name: "video.poster_paint",
      surface: "server_thumb",
      target: "warm",
      outcome: "ok",
      durationMs: 14,
    }))

    // Remount 113s later with stale 59,089ms entry still at .at(-1) must report warm paint, not 59,089ms cold.
    nowMs = 120_000
    const staleEntry = {
      startTime: 1_000,
      responseEnd: 60_089,
      duration: 59_089,
      transferSize: 14_000,
      decodedBodySize: 14_000,
    } as unknown as PerformanceEntry
    perfSpy.mockReturnValue([staleEntry])
    const remountFile = attachment({
      name: "remount-poster.mp4",
      url: "/api/community/channels/c1/attachments/v2b",
      contentType: "video/mp4",
      thumbnailUrl: "https://cdn.example/poster-stale.jpg",
      width: 1280,
      height: 720,
    })
    act(() => {
      renderer = render(React.createElement(AttachmentCard, { attachment: remountFile }))
    })
    nowMs = 120_003
    const imgStale = renderer!.getByTestId("community-media-block-remount-poster.mp4").querySelector("img")!
    act(() => { fireEvent.load(imgStale) })
    expect(trackSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      name: "video.poster_paint",
      surface: "server_thumb",
      target: "warm",
      outcome: "ok",
      durationMs: 3,
    }))

    // Offscreen lazy card scrolled into view 59s after mount measures from intersection, not mount.
    let ioCallback: IntersectionObserverCallback | null = null
    vi.stubGlobal("IntersectionObserver", class {
      readonly root = null
      readonly rootMargin = "200px"
      readonly scrollMargin = "0px"
      readonly thresholds = [0]
      constructor(cb: IntersectionObserverCallback) { ioCallback = cb }
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() { return [] }
    })
    nowMs = 200_000
    perfSpy.mockReturnValue([])
    const lazyFile = attachment({
      name: "lazy-poster.mp4",
      url: "/api/community/channels/c1/attachments/v3",
      contentType: "video/mp4",
      thumbnailUrl: "https://cdn.example/poster-lazy.jpg",
      width: 640,
      height: 360,
    })
    act(() => {
      renderer = render(React.createElement(AttachmentCard, { attachment: lazyFile }))
    })
    act(() => {
      ioCallback?.([{ isIntersecting: false } as IntersectionObserverEntry], {} as IntersectionObserver)
    })
    nowMs = 259_000
    act(() => {
      ioCallback?.([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver)
    })
    nowMs = 259_045
    const imgLazy = renderer!.getByTestId("community-media-block-lazy-poster.mp4").querySelector("img")!
    act(() => { fireEvent.load(imgLazy) })
    expect(trackSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      name: "video.poster_paint",
      surface: "server_thumb",
      target: "cold",
      outcome: "ok",
      durationMs: 45,
    }))

    // Offscreen load without ResourceTiming or intersection skips emitting a fabricated 59s metric.
    trackSpy.mockClear()
    nowMs = 300_000
    const unmeasuredFile = attachment({
      name: "offscreen-poster.mp4",
      url: "/api/community/channels/c1/attachments/v3b",
      contentType: "video/mp4",
      thumbnailUrl: "https://cdn.example/poster-offscreen.jpg",
      width: 640,
      height: 360,
    })
    act(() => {
      renderer = render(React.createElement(AttachmentCard, { attachment: unmeasuredFile }))
    })
    act(() => {
      ioCallback?.([{ isIntersecting: false } as IntersectionObserverEntry], {} as IntersectionObserver)
    })
    nowMs = 359_000
    const imgOffscreen = renderer!.getByTestId("community-media-block-offscreen-poster.mp4").querySelector("img")!
    act(() => { fireEvent.load(imgOffscreen) })
    expect(trackSpy).not.toHaveBeenCalled()

    // Offscreen error omits fabricated 59s duration; visible error anchors duration to intersection time.
    nowMs = 400_000
    const offscreenErrFile = attachment({
      name: "offscreen-err.mp4",
      url: "/api/community/channels/c1/attachments/v3c",
      contentType: "video/mp4",
      thumbnailUrl: "https://cdn.example/poster-err-offscreen.jpg",
      width: 640,
      height: 360,
    })
    act(() => {
      renderer = render(React.createElement(AttachmentCard, { attachment: offscreenErrFile }))
    })
    act(() => {
      ioCallback?.([{ isIntersecting: false } as IntersectionObserverEntry], {} as IntersectionObserver)
    })
    nowMs = 459_000
    act(() => {
      fireEvent.error(renderer!.getByTestId("community-media-block-offscreen-err.mp4").querySelector("img")!)
    })
    expect(trackSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      name: "video.poster_paint",
      surface: "server_thumb",
      target: "cold",
      outcome: "error",
    }))
    expect((trackSpy.mock.calls.at(-1)![0] as { durationMs?: number }).durationMs).toBeUndefined()

    nowMs = 500_000
    const visibleErrFile = attachment({
      name: "visible-err.mp4",
      url: "/api/community/channels/c1/attachments/v3d",
      contentType: "video/mp4",
      thumbnailUrl: "/media/v1/c/c1/a/v3d/thumb/eyJrIjoiYXR0In0.c2ln",
      width: 640,
      height: 360,
    })
    act(() => {
      renderer = render(React.createElement(AttachmentCard, { attachment: visibleErrFile }))
    })
    nowMs = 510_000
    act(() => {
      ioCallback?.([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver)
    })
    // Trigger signed-URL -> canonical fallback while already visible so src-change timing resets cleanly.
    nowMs = 510_050
    act(() => {
      fireEvent.error(renderer!.getByTestId("community-media-block-visible-err.mp4").querySelector("img")!)
    })
    nowMs = 510_080
    act(() => {
      fireEvent.error(renderer!.getByTestId("community-media-block-visible-err.mp4").querySelector("img")!)
    })
    expect(trackSpy).toHaveBeenLastCalledWith(expect.objectContaining({
      name: "video.poster_paint",
      surface: "server_thumb",
      target: "cold",
      outcome: "error",
      durationMs: 30,
    }))

    // Scrolling offscreen updates live visibility; changing thumbnailUrl measures the new poster cleanly.
    trackSpy.mockClear()
    nowMs = 600_000
    act(() => {
      ioCallback?.([{ isIntersecting: false } as IntersectionObserverEntry], {} as IntersectionObserver)
    })
    act(() => {
      renderer!.rerender(React.createElement(AttachmentCard, {
        attachment: { ...visibleErrFile, thumbnailUrl: "https://cdn.example/poster-new.jpg" },
      }))
    })
    nowMs = 600_005
    act(() => {
      ioCallback?.([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver)
    })
    nowMs = 600_015
    act(() => {
      fireEvent.load(renderer!.getByTestId("community-media-block-visible-err.mp4").querySelector("img")!)
    })
    expect(trackSpy).toHaveBeenCalledWith(expect.objectContaining({
      name: "video.poster_paint",
      surface: "server_thumb",
      target: "warm",
      outcome: "ok",
      durationMs: 10,
    }))
  })

  it("resets poster failure when thumbnailUrl changes and omits broken img from lazy fallback", async () => {
    const videoFile = attachment({
      name: "ctx-open.mp4",
      url: "/api/community/channels/c1/attachments/v4",
      contentType: "video/mp4",
      thumbnailUrl: "/api/community/channels/c1/attachments/v4/thumb-a",
      width: 1280,
      height: 720,
    })
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(React.createElement(AttachmentCard, { attachment: videoFile }))
    })
    const card = renderer!.getByTestId("community-media-block-ctx-open.mp4")
    act(() => { fireEvent.error(card.querySelector("img")!) })
    expect(card.querySelector("img")).toBeNull()

    // Updating thumbnailUrl resets failure state so the new poster renders
    act(() => {
      renderer!.rerender(React.createElement(AttachmentCard, {
        attachment: { ...videoFile, thumbnailUrl: "/api/community/channels/c1/attachments/v4/thumb-b" },
      }))
    })
    expect(card.querySelector("img")?.getAttribute("src")).toBe("/api/community/channels/c1/attachments/v4/thumb-b")
  })

  it("falls back once from expired /media/v1/* poster URL to canonical /api/.../thumbnail and stops on second error", () => {
    const signedThumb = "/media/v1/c/c1/a/v5/thumb/eyJrIjoiYXR0In0.c2ln"
    const videoFile = attachment({
      name: "signed-poster.mp4", url: "/media/v1/c/c1/a/v5/file/eyJrIjoiYXR0In0.c2ln",
      contentType: "video/mp4", thumbnailUrl: signedThumb, width: 1280, height: 720,
    })
    let renderer: ReturnType<typeof render>
    act(() => { renderer = render(React.createElement(AttachmentCard, { attachment: videoFile })) })
    const card = renderer!.getByTestId("community-media-block-signed-poster.mp4")
    const img1 = card.querySelector("img")!
    expect(img1.getAttribute("src")).toBe(signedThumb)
    act(() => { fireEvent.error(img1) })
    const img2 = card.querySelector("img")!
    expect(img2.getAttribute("src")).toBe("/api/community/channels/c1/attachments/v5/thumbnail")
    act(() => { fireEvent.error(img2) })
    expect(card.querySelector("img")).toBeNull()
  })

  it("P1-4(b): Desktop openPane attachment preview checks panePreviewLazy without preloading modal bundle", async () => {
    const { DesktopPaneContext } = await import("@/contexts/community/desktop-pane-context")
    const {
      finishAnalyticsTimer,
      markAnalyticsTimerPhase,
      peekAnalyticsTimerToken,
      resetAnalyticsFoundationForTests,
    } = await import("@/lib/analytics-foundation")
    const { registerOverlayLoader } = await import("@/lib/community/analytics/overlay-open-spans")
    const { captureAnalyticsBeaconEvents } = await import("@/test/analytics-test-helpers")
    const modalPreload = vi.fn()
    registerOverlayLoader("attachment_sheet", { isLoaded: () => false, preload: modalPreload })
    const analytics = captureAnalyticsBeaconEvents()
    const openPane = vi.fn()
    const docFile = attachment({
      id: "att_pane_1",
      name: "spec.md",
      url: "/api/community/channels/c1/attachments/att_pane_1",
      contentType: "text/markdown",
    })
    let renderer!: ReturnType<typeof render>
    try {
      act(() => {
        renderer = render(React.createElement(
          DesktopPaneContext.Provider,
          { value: openPane },
          React.createElement(AttachmentCard, { attachment: docFile, onPreview: vi.fn() }),
        ))
      })
      const btn = renderer.getByTestId("community-attachment-card-spec.md")
      act(() => { fireEvent.pointerDown(btn, { button: 0 }) })
      // Desktop openPane path must preload panePreviewLazy, NOT the modal media-overlays bundle.
      expect(modalPreload).not.toHaveBeenCalled()
      expect(peekAnalyticsTimerToken("media_preview.open", "att_pane_1")).toBeGreaterThan(0)
      act(() => { fireEvent.click(btn) })
      expect(openPane).toHaveBeenCalledOnce()

      // Wait for panePreviewLazy preload to settle, then reopen via click — warm pane chunk must emit 0 ui.span.chunk
      await act(async () => {
        await import("./attachment-preview-sheet")
        await Promise.resolve()
        await Promise.resolve()
      })
      resetAnalyticsFoundationForTests()
      act(() => { fireEvent.click(btn) })
      expect(peekAnalyticsTimerToken("media_preview.open", "att_pane_1")).toBeGreaterThan(0)
      markAnalyticsTimerPhase("media_preview.open", "chunk_ready", "att_pane_1")
      markAnalyticsTimerPhase("media_preview.open", "fetch_start", "att_pane_1")
      markAnalyticsTimerPhase("media_preview.open", "fetch_ready", "att_pane_1")
      expect(finishAnalyticsTimer("media_preview.open", { matchId: "att_pane_1", afterPaint: false })).toBe(true)
      const events = await analytics.flushAndRead()
      expect(events.some((e) => (
        e.name === "media_preview.open"
        && e.surface === "attachment_sheet"
        && e.outcome === "ok"
      ))).toBe(true)
      expect(events.some((e) => e.name === "ui.span.chunk" && e.surface === "media_preview.open")).toBe(false)
      expect(modalPreload).not.toHaveBeenCalled()
    } finally {
      renderer?.unmount()
      analytics.restore()
    }
  })

  it("localizes retry download action label after a non-previewable file download fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(new Error("network down")))
    try {
      setLocale("zh-CN", { reload: false })
      const view = render(createElement(AttachmentCard, {
        attachment: attachment({
          name: "bundle.zip",
          url: "/attachments/bundle-fail.zip",
          contentType: "application/zip",
        }),
      }))
      const btn = view.container.querySelector<HTMLButtonElement>("button")!
      await act(async () => {
        fireEvent.click(btn)
        await Promise.resolve()
      })
      await waitFor(() => expect(btn.getAttribute("aria-label")).toContain(m.community_messages_media_retry_download()))
      view.unmount()
    } finally {
      setLocale("en", { reload: false })
    }
  })
})
