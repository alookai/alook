import React, { createElement, type PropsWithChildren } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render as rtlRawRender, screen, waitFor } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { writeCommunityProfilePatches } from "@/lib/community/social/profile-seed"
import {
  AttachmentPreviewSheet,
  readAttachmentBytes,
  readAttachmentText,
} from "./attachment-preview-sheet"
import type { FileAttachment } from "@/lib/community/models/message"
import { MAX_PDF_ATTACHMENT_PREVIEW_BYTES } from "@/lib/community/media/attachment-presentation"
import { SESSION_ACCOUNT_HEADER, SESSION_ACCOUNT_MISMATCH_HEADER } from "@/lib/session-account"

const dynamicMock = vi.hoisted(() => ({
  loaders: [] as Array<() => Promise<unknown>>,
  options: [] as Array<Record<string, unknown>>,
}))

vi.mock("next/dynamic", () => ({
  default: (loader: () => Promise<unknown>, options: Record<string, unknown>) => {
    dynamicMock.loaders.push(loader)
    const index = dynamicMock.options.push(options) - 1
    return index === 0
      ? ({ content, language }: { content: string; language: string | null }) => React.createElement(
          "pre",
          { "data-code-language": language ?? "plain" },
          content,
        )
      : ({ data }: { data: Uint8Array }) => React.createElement(
          "div",
          { "data-testid": "community-pdf-preview", "data-byte-length": data.byteLength },
        )
  },
}))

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
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("readAttachmentText", () => {
  it("rejects denied and oversized responses", async () => {
    await expect(readAttachmentText(new Response("no", { status: 404 }))).rejects.toThrow("404")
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
  it("keeps the syntax-preview subtree client-only with a stable loading state", async () => {
    expect(dynamicMock.options[0]?.ssr).toBe(false)
    const loading = dynamicMock.options[0]?.loading as (() => React.ReactElement) | undefined
    expect(loading).toBeTypeOf("function")
    const { container } = render(loading!())
    const state = container.querySelector('[data-testid="community-code-preview"]')!
    expect(state.getAttribute("role")).toBe("status")
    expect(state.getAttribute("aria-busy")).toBe("true")
    expect(state.textContent).toContain("Loading syntax highlighter")
    expect(state.querySelector(".sr-only")?.textContent).toContain("Loading syntax highlighter")
    expect(state.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThanOrEqual(6)
  })

  it("keeps the PDF renderer client-only with a stable loading state", async () => {
    expect(dynamicMock.options[1]?.ssr).toBe(false)
    await expect(dynamicMock.loaders[1]!()).resolves.toBeTypeOf("function")
    const loading = dynamicMock.options[1]?.loading as (() => React.ReactElement) | undefined
    const { container } = render(loading!())
    const state = container.querySelector('[data-testid="community-pdf-preview-status"]')!
    expect(state.getAttribute("role")).toBe("status")
    expect(state.getAttribute("aria-busy")).toBe("true")
    expect(state.textContent).toContain("Loading PDF renderer")
    expect(state.querySelector(".sr-only")?.textContent).toContain("Loading PDF renderer")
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
    expect(renderer.container.querySelector("p")?.textContent).toContain("text/markdown · 128 B")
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
    await flush()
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
    await flush()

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
      .some((node) => node.textContent?.includes("403"))).toBe(true))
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

  it("navigates to privacy settings via navigatePath when clicking Turn it off inside AttachmentPreviewSheet", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("# Safe notes", { status: 200 })))
    const { client, registry } = await createCommunityQueryOwner("owner-1")
    await writeCommunityProfilePatches([
      {
        id: "bot-moose",
        identityAbout: { name: "Moose", discriminator: "1234", kind: "bot", ownerUserId: "owner-1" },
        avatar: { avatar: null, avatarVersion: 0 },
      },
    ], registry)
    const onOpenChange = vi.fn()
    const navigatePath = vi.fn(() => onOpenChange(false))
    registry.runtime.ui.actions.registerUiHandlers({ navigatePath })

    const wrapper = ({ children }: PropsWithChildren) =>
      createElement(CommunityTestProvider, { client, registry, retainOwner: true }, children)

    const view = rtlRawRender(
      createElement(AttachmentPreviewSheet, {
        attachment: file({
          piiFiltered: true,
          piiBotId: "bot-moose",
          piiFilters: [{ filterId: "builtin.emails", filterName: "Email addresses" }],
        }),
        open: true,
        onOpenChange,
      }),
      { wrapper },
    )
    try {
      const badge = view.container.querySelector<HTMLElement>("[data-attachment-pii-filtered='true']")!
      expect(badge).not.toBeNull()
      fireEvent.click(badge)
      const link = screen.getByRole("link", { name: "Turn it off" })
      expect(link).toHaveAttribute("href", "/c/me/privacy?bot=bot-moose&filter=builtin.emails")
      fireEvent.click(link)
      expect(navigatePath).toHaveBeenCalledExactlyOnceWith("/c/me/privacy?bot=bot-moose&filter=builtin.emails")
      expect(onOpenChange).toHaveBeenCalledWith(false)
    } finally {
      view.unmount()
    }
  })
})
