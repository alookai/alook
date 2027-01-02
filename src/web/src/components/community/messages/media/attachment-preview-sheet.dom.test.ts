import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { renderToString } from "react-dom/server"
import React, { createElement, type PropsWithChildren } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render as rtlRawRender, screen, waitFor } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { writeCommunityProfilePatches } from "@/lib/community/social/profile-seed"
import {
  AttachmentPreviewSheet,
  CodePreview,
  PdfPreview,
  readAttachmentBytes,
  readAttachmentText,
} from "./attachment-preview-sheet"
import type { FileAttachment } from "@/lib/community/models/message"
import { MAX_PDF_ATTACHMENT_PREVIEW_BYTES } from "@/lib/community/media/attachment-presentation"
import { SESSION_ACCOUNT_HEADER, SESSION_ACCOUNT_MISMATCH_HEADER } from "@/lib/session-account"
import { resetTransferCapabilitiesForTest, setTransferCapabilitiesOverrideForTest } from "@/lib/transfer"

vi.mock("@/components/community/shell/community-sheet", () => ({
  CommunitySheet: ({
    title,
    description,
    footer,
    children,
    bodyTestId,
    bodyClassName,
  }: {
    title: React.ReactNode
    description?: React.ReactNode
    footer?: React.ReactNode
    children: React.ReactNode
    bodyTestId?: string
    bodyClassName?: string
  }) => React.createElement(
    "div",
    null,
    React.createElement("h2", null, title),
    description != null && React.createElement("p", null, description),
    React.createElement("main", { "data-testid": bodyTestId, className: bodyClassName }, children),
    React.createElement("footer", null, footer),
  ),
}))

vi.mock("@/components/ui/sheet-resize-handle", () => ({
  useSheetResize: () => ({
    width: 520,
    onPointerDown: vi.fn(),
    onPointerMove: vi.fn(),
    onPointerUp: vi.fn(),
  }),
  SheetResizeHandle: () => null,
}))

vi.mock("../markdown/message-body", () => ({
  MessageBody: ({ text }: { text: string }) => React.createElement("article", { "data-markdown": true }, text),
}))

vi.mock("./code-preview", () => ({
  CodePreview: ({ content, language }: { content: string; language: string | null }) => React.createElement(
    "pre",
    { "data-code-language": language ?? "plain" },
    content,
  ),
}))

vi.mock("./pdf-preview", () => ({
  PdfPreview: ({ data }: { data: Uint8Array }) => React.createElement(
    "div",
    { "data-testid": "community-pdf-preview", "data-byte-length": data.byteLength },
  ),
}))

function file(overrides: Partial<FileAttachment> = {}): FileAttachment {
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

async function flush(): Promise<void> {
  await act(async () => {
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0)
    else await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

afterEach(() => {
  resetTransferCapabilitiesForTest()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("readAttachmentText", () => {
  it("rejects denied and oversized responses with plain-language errors", async () => {
    await expect(readAttachmentText(new Response("no", { status: 403 }))).rejects.toThrow(
      "You don't have access to this file.",
    )
    await expect(readAttachmentText(new Response("no", { status: 404 }))).rejects.toThrow(
      "This file is no longer available.",
    )
    await expect(readAttachmentText(new Response("err", { status: 500 }))).rejects.toThrow(
      "Couldn't open this file. Try again or download it instead.",
    )
    await expect(readAttachmentText(new Response("large", {
      headers: { "content-length": String(1024 * 1024 + 1) },
    }))).rejects.toThrow("too large")
  })

  it("limits a streamed response even without content-length", async () => {
    const response = new Response(new Uint8Array([1, 2, 3, 4]))
    await expect(readAttachmentText(response, 3)).rejects.toThrow("too large")
  })
})

describe("readAttachmentBytes", () => {
  it("accepts the exact limit and rejects declared or streamed overflow", async () => {
    await expect(readAttachmentBytes(new Response(new Uint8Array([1, 2, 3])), 3))
      .resolves.toEqual(new Uint8Array([1, 2, 3]))
    await expect(readAttachmentBytes(new Response(new Uint8Array([1]), {
      headers: { "content-length": "4" },
    }), 3)).rejects.toThrow("too large")
    await expect(readAttachmentBytes(new Response(new Uint8Array([1, 2, 3, 4])), 3))
      .rejects.toThrow("too large")
  })

  it("reads a bodyless response through the bounded array-buffer fallback", async () => {
    const response = {
      ok: true,
      headers: new Headers(),
      body: null,
      arrayBuffer: vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3]).buffer),
    } as unknown as Response
    await expect(readAttachmentBytes(response, 3)).resolves.toEqual(new Uint8Array([1, 2, 3]))
  })
})

describe("AttachmentPreviewSheet", () => {
  it("keeps the syntax-preview subtree client-only with a stable loading state", () => {
    const container = document.createElement("div")
    container.innerHTML = renderToString(createElement(CodePreview, { content: "client source", language: null }))
    expect(container.querySelector("[data-code-language], [data-byte-length]")).toBeNull()
    const state = container.querySelector('[data-testid="community-code-preview"]')!
    expect(state.getAttribute("role")).toBe("status")
    expect(state.getAttribute("aria-busy")).toBe("true")
    expect(state.textContent).toContain("Loading code preview")
    expect(state.querySelector(".sr-only")?.textContent).toContain("Loading code preview")
    expect(state.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThanOrEqual(6)
  })

  it("keeps the PDF renderer client-only with a stable loading state", () => {
    const container = document.createElement("div")
    container.innerHTML = renderToString(createElement(PdfPreview, { data: new Uint8Array([1, 2]) }))
    expect(container.querySelector("[data-code-language], [data-byte-length]")).toBeNull()
    const state = container.querySelector('[data-testid="community-pdf-preview-status"]')!
    expect(state.getAttribute("role")).toBe("status")
    expect(state.getAttribute("aria-busy")).toBe("true")
    expect(state.textContent).toContain("Loading PDF")
    expect(state.querySelector(".sr-only")?.textContent).toContain("Loading PDF")
    expect(state.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThanOrEqual(4)
  })

  it("fetches private Markdown, renders it safely, and exposes metadata/download", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("# Hello", { status: 200 }))
      .mockResolvedValueOnce(new Response("download bytes", { status: 200 }))
    const click = vi.spyOn(window.HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined)
    vi.stubGlobal("fetch", fetchMock)
    vi.stubGlobal("URL", { createObjectURL: vi.fn(() => "blob:preview"), revokeObjectURL: vi.fn() })
    const renderer = render(React.createElement(AttachmentPreviewSheet, {
      attachment: file(),
      open: true,
      onOpenChange: vi.fn(),
    }))
    await flush()
    expect(fetchMock).toHaveBeenCalledWith("/attachments/a1", expect.objectContaining({
      credentials: "same-origin",
      signal: expect.any(AbortSignal),
      headers: { [SESSION_ACCOUNT_HEADER]: "viewer" },
    }))
    await waitFor(() => expect(renderer.container.querySelector("[data-markdown]")?.textContent).toBe("# Hello"))
    const download = renderer.container.querySelector<HTMLButtonElement>(
      '[data-testid="community-attachment-preview-download"]',
    )!
    expect(download.tagName).toBe("BUTTON")
    expect(download.textContent).toContain("Download")
    expect(renderer.container.querySelector("footer")?.contains(download)).toBe(true)
    expect(renderer.container.querySelector("p")?.textContent).toContain("Text · 128\u00A0B")
    await act(async () => {
      download.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/attachments/a1", {
      credentials: "same-origin",
      signal: expect.any(AbortSignal),
      headers: { [SESSION_ACCOUNT_HEADER]: "viewer" },
    })
    await waitFor(() => expect(click).toHaveBeenCalledOnce())
    expect(click.mock.contexts[0]).toEqual(expect.objectContaining({ href: "blob:preview", download: "notes.md" }))
    expect(click).toHaveBeenCalledOnce()
    await waitFor(() => expect(renderer.container.querySelector(
      '[data-testid="community-attachment-preview-download"]',
    )?.textContent)
      .toContain("Download started"))
  })

  it("aborts the old request on switch and never paints its stale result", async () => {
    const requests: Array<{
      resolve: (response: Response) => void
      signal: AbortSignal
    }> = []
    vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) => new Promise<Response>((resolve) => {
      requests.push({ resolve, signal: init.signal as AbortSignal })
    })))
    const renderer = render(React.createElement(AttachmentPreviewSheet, {
      attachment: file(),
      open: true,
      onOpenChange: vi.fn(),
    }))
    expect(requests).toHaveLength(1)

    renderer.rerender(React.createElement(AttachmentPreviewSheet, {
      attachment: file({ name: "second.txt", url: "/attachments/a2", contentType: "text/plain" }),
      open: true,
      onOpenChange: vi.fn(),
    }))
    expect(requests[0]?.signal.aborted).toBe(true)
    expect(requests).toHaveLength(2)

    requests[1]!.resolve(new Response("second", { status: 200 }))
    await act(async () => {
      await flush()
      await vi.dynamicImportSettled()
    })
    await waitFor(() => expect(renderer.container.querySelector("pre")?.textContent).toBe("second"))

    requests[0]!.resolve(new Response("stale", { status: 200 }))
    await flush()
    expect(renderer.container.querySelector("pre")?.textContent).toBe("second")
  })

  it("keeps the exact PDF cap eligible and hands authenticated bytes to the lazy renderer", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(new Uint8Array([37, 80, 68, 70]), {
      status: 200,
    }))
    vi.stubGlobal("fetch", fetchMock)
    const renderer = render(React.createElement(AttachmentPreviewSheet, {
      attachment: file({
        name: "report.pdf",
        contentType: "application/pdf",
        sizeBytes: MAX_PDF_ATTACHMENT_PREVIEW_BYTES,
      }),
      open: true,
      onOpenChange: vi.fn(),
    }))
    await act(async () => {
      await flush()
      await vi.dynamicImportSettled()
    })

    expect(fetchMock).toHaveBeenCalledWith("/attachments/a1", expect.objectContaining({
      credentials: "same-origin",
    }))
    await waitFor(() => expect(renderer.container.querySelector('[data-testid="community-pdf-preview"]')
      ?.getAttribute("data-byte-length")).toBe("4"))
    expect(renderer.container.querySelector(
      '[data-testid="community-attachment-preview-download"]',
    )).not.toBeNull()
  })

  it("rejects a known oversized PDF before fetch while preserving Download", async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    const renderer = render(React.createElement(AttachmentPreviewSheet, {
      attachment: file({
        name: "large.pdf",
        contentType: "application/pdf",
        sizeBytes: MAX_PDF_ATTACHMENT_PREVIEW_BYTES + 1,
      }),
      open: true,
      onOpenChange: vi.fn(),
    }))

    expect(fetchMock).not.toHaveBeenCalled()
    expect([...renderer.container.querySelectorAll("p")]
      .some((node) => node.textContent?.includes("too large"))).toBe(true)
    expect(renderer.container.querySelector(
      '[data-testid="community-attachment-preview-download"]',
    )).not.toBeNull()
  })

  it("aborts PDF acquisition when the sheet closes", async () => {
    let requestSignal: AbortSignal | undefined
    vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) => {
      requestSignal = init.signal as AbortSignal
      return new Promise<Response>(() => {})
    }))
    const attachment = file({ name: "report.pdf", contentType: "application/pdf" })
    const renderer = render(React.createElement(AttachmentPreviewSheet, {
      attachment,
      open: true,
      onOpenChange: vi.fn(),
    }))

    expect(requestSignal?.aborted).toBe(false)
    renderer.rerender(React.createElement(AttachmentPreviewSheet, {
      attachment,
      open: false,
      onOpenChange: vi.fn(),
    }))
    expect(requestSignal?.aborted).toBe(true)
    expect(renderer.container.querySelectorAll('[data-testid="community-pdf-preview"]'))
      .toHaveLength(0)
  })

  it("keeps Download available when the authenticated PDF request is denied", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("denied", { status: 403 })))
    const renderer = render(React.createElement(AttachmentPreviewSheet, {
      attachment: file({ name: "private.pdf", contentType: "application/pdf" }),
      open: true,
      onOpenChange: vi.fn(),
    }))
    await flush()

    await waitFor(() => expect([...renderer.container.querySelectorAll("p")]
      .some((node) => node.textContent?.includes("You don't have access to this file."))).toBe(true))
    expect(renderer.container.querySelector(
      '[data-testid="community-attachment-preview-download"]',
    )).not.toBeNull()
  })

  it("passes the resolved source language to CodePreview", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("const answer = 42", { status: 200 })))
    const renderer = render(React.createElement(AttachmentPreviewSheet, {
      attachment: file({ name: "answer.ts", contentType: "application/octet-stream" }),
      open: true,
      onOpenChange: vi.fn(),
    }))
    await flush()
    await waitFor(() => expect(renderer.container.querySelector('[data-code-language="typescript"]')?.textContent).toBe("const answer = 42"))
    const preview = renderer.container.querySelector('[data-code-language="typescript"]')!
    expect(preview.textContent).toBe("const answer = 42")
  })

  it("renders Markdown preview content inside the attachment preview container", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("# Hello", { status: 200 })))
    const renderer = render(React.createElement(AttachmentPreviewSheet, {
      attachment: file(),
      open: true,
      onOpenChange: vi.fn(),
    }))
    await flush()

    const content = renderer.container.querySelector(
      '[data-testid="community-attachment-preview-content"]',
    )!
    await waitFor(() => expect(content.querySelector("[data-markdown]")?.textContent).toBe("# Hello"))
  })

  it("keeps the existing one MiB ceiling for code", async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    const renderer = render(React.createElement(AttachmentPreviewSheet, {
      attachment: file({
        name: "large.ts",
        contentType: "application/octet-stream",
        sizeBytes: 1024 * 1024 + 1,
      }),
      open: true,
      onOpenChange: vi.fn(),
    }))
    expect(fetchMock).not.toHaveBeenCalled()
    expect([...renderer.container.querySelectorAll("p")]
      .some((node) => node.textContent?.includes("too large"))).toBe(true)
  })

  it("aborts preview on 409 account mismatch without rendering stale bytes", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("mismatch", {
      status: 409,
      headers: { [SESSION_ACCOUNT_MISMATCH_HEADER]: "1" },
    }))
    vi.stubGlobal("fetch", fetchMock)
    const renderer = render(React.createElement(AttachmentPreviewSheet, {
      attachment: file(),
      open: true,
      onOpenChange: vi.fn(),
    }))
    await flush()
    expect(fetchMock).toHaveBeenCalledWith("/attachments/a1", expect.objectContaining({
      headers: { [SESSION_ACCOUNT_HEADER]: "viewer" },
    }))
    expect(renderer.container.querySelector("[data-markdown]")).toBeNull()
  })

  it("redirects to sign-in on 401 preview responses", async () => {
    const assign = vi.fn()
    const realWindow = window
    vi.stubGlobal("window", new Proxy(realWindow, {
      get(target, key) {
        return key === "location" ? { origin: "https://alook.test", assign } : Reflect.get(target, key, target)
      },
    }))
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("unauthorized", { status: 401 })))
    render(React.createElement(AttachmentPreviewSheet, {
      attachment: file(),
      open: true,
      onOpenChange: vi.fn(),
    }))
    await flush()
    await waitFor(() => expect(assign).toHaveBeenCalledWith(new URL("/sign-in", "https://alook.test")))
  })

  it("keeps Save, Share, and Cancel in a single flex-nowrap row on mobile native capabilities", async () => {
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
    let resolveDownload!: (response: Response) => void
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response("# Hello", { status: 200 }))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveDownload = resolve })))
    const renderer = render(React.createElement(AttachmentPreviewSheet, {
      attachment: file(),
      open: true,
      onOpenChange: vi.fn(),
    }))
    await flush()
    await waitFor(() => expect(renderer.container.querySelector("[data-markdown]")).not.toBeNull())

    const saveBtn = renderer.container.querySelector<HTMLButtonElement>(
      '[data-testid="community-attachment-preview-download"]',
    )!
    const shareBtn = renderer.container.querySelector<HTMLButtonElement>(
      '[data-testid="community-attachment-preview-share"]',
    )!
    expect(saveBtn.textContent).toBe("Save file")
    expect(shareBtn.textContent).toBe("Share")
    expect(saveBtn.parentElement?.className).toContain("flex-nowrap")
    expect(saveBtn.className).toContain("flex-1")
    expect(shareBtn.className).toContain("flex-1")

    fireEvent.click(saveBtn)
    await waitFor(() => expect(saveBtn.textContent).toBe("Cancel"))
    fireEvent.click(saveBtn)
    resolveDownload(new Response("bytes", { status: 200 }))
    await flush()

    fireEvent.click(shareBtn)
    await flush()
  })

  it("emits media_preview.open spans for attachment_sheet and isolates multi-pane unmount cancellation", async () => {
    const { captureAnalyticsBeaconEvents } = await import("@/test/analytics-test-helpers")
    const { peekAnalyticsTimerToken } = await import("@/lib/analytics-foundation")
    const { startMediaPreviewOpen } = await import("@/lib/community/analytics/overlay-open-spans")
    const analytics = captureAnalyticsBeaconEvents()

    try {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("# Span Test", { status: 200 })))
      startMediaPreviewOpen("attachment_sheet", "/attachments/a-span", { pointerDown: true })
      const renderer = render(React.createElement(AttachmentPreviewSheet, {
        attachment: file({ url: "/attachments/a-span", name: "secret-doc.md" }),
        open: true,
        onOpenChange: vi.fn(),
      }))
      await flush()
      await waitFor(() => expect(renderer.container.querySelector("[data-markdown]")).not.toBeNull())
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined))))
      })
      const events = await analytics.flushAndRead()
      expect(events.some((e) => (
        e.name === "media_preview.open" && e.surface === "attachment_sheet" && e.outcome === "ok"
      ))).toBe(true)
      expect(events.some((e) => e.name === "ui.span.paint_gpu" && e.surface === "media_preview.open")).toBe(true)
      expect(JSON.stringify(events)).not.toContain("secret-doc.md")

      // P1-4(c): Unmounting Desktop Pane A must not cancel an active media_preview.open timer for Attachment B
      const bToken = startMediaPreviewOpen("attachment_sheet", "att-b")
      expect(bToken).toBeGreaterThan(0)
      renderer.unmount()
      expect(peekAnalyticsTimerToken("media_preview.open", "att-b")).toBe(bToken)
    } finally {
      analytics.restore()
    }
  })

  it("reopens a cached attachment warm with zero refetch and emits warm ok while preserving preview_unavailable for truly unavailable files", async () => {
    const { captureAnalyticsBeaconEvents } = await import("@/test/analytics-test-helpers")
    const { registerOverlayLoader, startMediaPreviewOpen } = await import(
      "@/lib/community/analytics/overlay-open-spans"
    )
    const analytics = captureAnalyticsBeaconEvents()

    try {
      registerOverlayLoader("attachment_sheet", { isLoaded: () => true, preload: vi.fn() })
      const fetchMock = vi.fn().mockResolvedValue(new Response("# Warm Cache Body", { status: 200 }))
      vi.stubGlobal("fetch", fetchMock)
      const doc = file({ id: "att-warm-1", url: "/attachments/a-warm", name: "warm-doc.md" })

      // 1. First open (cold data fetch)
      startMediaPreviewOpen("attachment_sheet", doc.id!)
      const renderer = render(React.createElement(AttachmentPreviewSheet, {
        attachment: doc,
        open: true,
        onOpenChange: vi.fn(),
      }))
      await flush()
      await waitFor(() => expect(renderer.container.textContent).toContain("Warm Cache Body"))
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined))))
      })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      await analytics.flushAndRead()

      // 2. Close sheet, then warm reopen the exact same attachment -> instant cache hit, 0 refetch, warm ok
      renderer.rerender(React.createElement(AttachmentPreviewSheet, {
        attachment: null,
        open: false,
        onOpenChange: vi.fn(),
      }))
      await flush()
      startMediaPreviewOpen("attachment_sheet", doc.id!)
      renderer.rerender(React.createElement(AttachmentPreviewSheet, {
        attachment: doc,
        open: true,
        onOpenChange: vi.fn(),
      }))
      await flush()
      await waitFor(() => expect(renderer.container.textContent).toContain("Warm Cache Body"))
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined))))
      })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const warmEvents = await analytics.flushAndRead()
      expect(warmEvents).toEqual(expect.arrayContaining([
        expect.objectContaining({
          name: "media_preview.open",
          surface: "attachment_sheet",
          target: "warm",
          outcome: "ok",
        }),
      ]))

      // 3. Truly unavailable attachment opened directly still emits preview_unavailable
      const oversized = file({
        id: "att-oversized",
        url: "/attachments/a-big",
        name: "huge.md",
        sizeBytes: 1024 * 1024 + 1,
      })
      startMediaPreviewOpen("attachment_sheet", oversized.id!)
      renderer.rerender(React.createElement(AttachmentPreviewSheet, {
        attachment: oversized,
        open: true,
        onOpenChange: vi.fn(),
      }))
      await flush()
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined))))
      })
      const unavailEvents = await analytics.flushAndRead()
      expect(unavailEvents).toEqual(expect.arrayContaining([
        expect.objectContaining({
          name: "media_preview.open",
          surface: "attachment_sheet",
          outcome: "error",
          errorCode: "preview_unavailable",
        }),
      ]))
      renderer.unmount()
    } finally {
      analytics.restore()
    }
  })

  it("retries cleanly without flashing stale error or preview_load_failed when reopening after a failed fetch", async () => {
    const { captureAnalyticsBeaconEvents } = await import("@/test/analytics-test-helpers")
    const { registerOverlayLoader, startMediaPreviewOpen } = await import(
      "@/lib/community/analytics/overlay-open-spans"
    )
    const analytics = captureAnalyticsBeaconEvents()
    try {
      registerOverlayLoader("attachment_sheet", { isLoaded: () => true, preload: vi.fn() })
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(new Response("server error", { status: 500 }))
        .mockResolvedValueOnce(new Response("# Recovered Content", { status: 200 }))
      vi.stubGlobal("fetch", fetchMock)
      const doc = file({ id: "att-retry-1", url: "/attachments/a-retry", name: "retry-doc.md" })

      // 1. Initial open fails
      startMediaPreviewOpen("attachment_sheet", doc.id!)
      const renderer = render(React.createElement(AttachmentPreviewSheet, {
        attachment: doc,
        open: true,
        onOpenChange: vi.fn(),
      }))
      await flush()
      await waitFor(() => expect(renderer.container.textContent).toContain("Couldn't open this file"))
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined))))
      })
      await analytics.flushAndRead()

      // 2. Close, then reopen -> must show loading during refetch and emit ok (NOT stale preview_load_failed)
      renderer.rerender(React.createElement(AttachmentPreviewSheet, {
        attachment: doc,
        open: false,
        onOpenChange: vi.fn(),
      }))
      startMediaPreviewOpen("attachment_sheet", doc.id!)
      renderer.rerender(React.createElement(AttachmentPreviewSheet, {
        attachment: doc,
        open: true,
        onOpenChange: vi.fn(),
      }))
      await flush()
      await waitFor(() => {
        expect(renderer.container.querySelector("[data-markdown]")?.textContent).toContain("# Recovered Content")
      })
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined))))
      })
      const reopenEvents = await analytics.flushAndRead()
      expect(reopenEvents).toEqual(expect.arrayContaining([
        expect.objectContaining({
          name: "media_preview.open",
          surface: "attachment_sheet",
          outcome: "ok",
        }),
      ]))
      expect(reopenEvents.some((e) => e.errorCode === "preview_load_failed")).toBe(false)
      renderer.unmount()
    } finally {
      analytics.restore()
    }
  })

  it("aborts in-flight fetches on close, unmount while open, and direct A->B switch without evicting warm cache", async () => {
    const signals: AbortSignal[] = []
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal)
      return new Promise<Response>(() => {})
    })
    vi.stubGlobal("fetch", fetchMock)

    const attA = file({ id: "att-a", url: "/attachments/inflight-a", name: "a.md" })
    const attB = file({ id: "att-b", url: "/attachments/inflight-b", name: "b.md" })
    const attC = file({ id: "att-c", url: "/attachments/inflight-c", name: "c.md" })

    // 1. Close (open: true -> false) aborts A
    const view1 = render(React.createElement(AttachmentPreviewSheet, {
      attachment: attA,
      open: true,
      onOpenChange: vi.fn(),
    }))
    await flush()
    expect(signals).toHaveLength(1)
    expect(signals[0]!.aborted).toBe(false)
    view1.rerender(React.createElement(AttachmentPreviewSheet, {
      attachment: attA,
      open: false,
      onOpenChange: vi.fn(),
    }))
    await flush()
    expect(signals[0]!.aborted).toBe(true)

    // 2. Direct A -> B switch while open stays true aborts B when switching to C
    view1.rerender(React.createElement(AttachmentPreviewSheet, {
      attachment: attB,
      open: true,
      onOpenChange: vi.fn(),
    }))
    await flush()
    expect(signals).toHaveLength(2)
    expect(signals[1]!.aborted).toBe(false)
    view1.rerender(React.createElement(AttachmentPreviewSheet, {
      attachment: attC,
      open: true,
      onOpenChange: vi.fn(),
    }))
    await flush()
    expect(signals[1]!.aborted).toBe(true)
    expect(signals).toHaveLength(3)
    expect(signals[2]!.aborted).toBe(false)

    // 3. Unmount while open: true (Desktop Side Panel close) aborts C
    view1.unmount()
    await flush()
    expect(signals[2]!.aborted).toBe(true)

    // 3b. Two concurrent panes on the same attachment: closing pane 1 keeps fetch alive;
    // closing both in the same batch aborts once no active observer remains.
    const sharedDoc = file({ id: "att-shared", url: "/attachments/inflight-shared", name: "shared.md" })
    const pane1 = render(React.createElement(AttachmentPreviewSheet, {
      attachment: sharedDoc,
      open: true,
      onOpenChange: vi.fn(),
    }))
    const pane2 = render(React.createElement(AttachmentPreviewSheet, {
      attachment: sharedDoc,
      open: true,
      onOpenChange: vi.fn(),
    }))
    await flush()
    expect(signals).toHaveLength(4)
    expect(signals[3]!.aborted).toBe(false)
    pane1.unmount()
    await flush()
    expect(signals[3]!.aborted).toBe(false)
    pane2.rerender(React.createElement(AttachmentPreviewSheet, {
      attachment: sharedDoc,
      open: false,
      onOpenChange: vi.fn(),
    }))
    await flush()
    expect(signals[3]!.aborted).toBe(true)
    pane2.unmount()

    // 4. Warm cached entry is preserved across unmount and re-mount (0 extra fetches)
    const warmDoc = file({ id: "att-warm-keep", url: "/attachments/warm-keep", name: "keep.md" })
    const warmFetch = vi.fn().mockResolvedValue(new Response("# Still Warm", { status: 200 }))
    vi.stubGlobal("fetch", warmFetch)
    const view2 = render(React.createElement(AttachmentPreviewSheet, {
      attachment: warmDoc,
      open: true,
      onOpenChange: vi.fn(),
    }))
    await flush()
    await waitFor(() => {
      expect(view2.container.querySelector("[data-markdown]")?.textContent).toContain("# Still Warm")
    })
    view2.unmount()
    const view3 = render(React.createElement(AttachmentPreviewSheet, {
      attachment: warmDoc,
      open: true,
      onOpenChange: vi.fn(),
    }))
    await flush()
    expect(view3.container.querySelector("[data-markdown]")?.textContent).toContain("# Still Warm")
    expect(warmFetch).toHaveBeenCalledTimes(1)
    view3.unmount()
  })

  it("renders localized category descriptions and unavailable preview copy for non-previewable categories", async () => {
    const cases: Array<[string, string, () => string]> = [
      ["photo.png", "image/png", () => m.community_messages_share_image_short()],
      [
        "memo.docx",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        () => m.community_messages_artifact_doc_desc(),
      ],
      [
        "budget.xlsx",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        () => m.community_messages_media_kind_spreadsheet(),
      ],
      [
        "deck.pptx",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        () => m.community_messages_media_kind_presentation(),
      ],
      ["voice.mp3", "audio/mpeg", () => m.community_messages_share_file_kind_audio()],
      ["clip.mp4", "video/mp4", () => m.community_messages_share_file_kind_video()],
      ["bundle.zip", "application/zip", () => m.community_messages_media_kind_archive()],
      ["blob.bin", "application/x-custom", () => m.community_messages_share_file_kind_file()],
    ]
    try {
      setLocale("zh-CN", { reload: false })
      for (const [name, contentType, expectedCategory] of cases) {
        const view = render(React.createElement(AttachmentPreviewSheet, {
          attachment: file({ name, contentType, url: `/attachments/${name}` }),
          open: true,
          onOpenChange: vi.fn(),
        }))
        await flush()
        expect(view.container.textContent).toContain(expectedCategory())
        expect(view.container.textContent).toContain(m.community_messages_media_cannot_preview_type())
        view.unmount()
      }
      const closed = render(React.createElement(AttachmentPreviewSheet, {
        attachment: null,
        open: false,
        onOpenChange: vi.fn(),
      }))
      closed.unmount()
    } finally {
      setLocale("en", { reload: false })
    }
  })
})
