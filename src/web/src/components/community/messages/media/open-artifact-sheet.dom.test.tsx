import { useEffect, useState } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { focusManager, onlineManager } from "@tanstack/react-query"
import { parseAnalyticsEvent } from "@alook/shared/analytics"
import { act, fireEvent, mockElementGeometry, screen, waitFor } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import { CurrentUserProvider } from "@/contexts/community/current-user"
import { useApplicationOwner } from "@/lib/application-owner"
import { flushAnalyticsEvents, resetAnalyticsFoundationForTests } from "@/lib/analytics-foundation"
import { ApiError } from "@/lib/errors"
import * as apiClient from "@/lib/api/client"
import {
  extractDocHeadings,
  markdownToDocJson,
  stripLeadingMatchingTitleHeading,
} from "@alook/shared/doc-markdown"
import { HTML_PREVIEW_SANDBOX } from "@/lib/community/media/html-preview-policy"
import { OPEN_ARTIFACT_SANDBOX } from "@/lib/community/media/open-artifact-policy"
import { tid } from "@/lib/community/testids"
import { MessageOpenArtifactCard, OpenArtifactCard } from "./open-artifact-card"
import { startPageOpenTimer } from "./open-artifact-lazy"
import { OpenArtifactSheet } from "./open-artifact-sheet"

const themeState = vi.hoisted(() => ({ resolvedTheme: "light" as "light" | "dark" }))

vi.mock("next-themes", () => ({
  useTheme: () => ({ resolvedTheme: themeState.resolvedTheme }),
}))

const samplePage = {
  kind: "alook_page" as const,
  id: "pg_launch",
  type: "page",
  title: "Q4 Product Brief",
}

function viewerTokenFixture(
  sig: string,
  options: {
    origin?: string
    version?: string
    staticDirect?: boolean
    canManageShare?: boolean
    expiresAt?: string
    allowedOrigins?: string[]
  } = {},
) {
  const origin = options.origin ?? "https://art-launch.alook.page"
  const version = options.version ?? "v1"
  const url = `${origin}/_p/${version}/${sig}/index.html`
  return {
    embedUrl: url,
    directUrl: url,
    ...(options.staticDirect ? { staticDirect: true, contentVersion: version, contentOrigin: origin } : {}),
    allowedOrigins: options.allowedOrigins ?? [origin],
    expiresAt: options.expiresAt ?? "2026-11-27T13:00:00Z",
    ...(options.canManageShare !== undefined ? { canManageShare: options.canManageShare } : {}),
  }
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}

function renderCardAndSheet(page: typeof samplePage & { excerpt?: string }, open: boolean) {
  return (
    <>
      <MessageOpenArtifactCard page={page} />
      <OpenArtifactSheet page={page} open={open} onOpenChange={vi.fn()} />
    </>
  )
}

function stubSendBeacon() {
  const sendBeacon = vi.fn<(url: string, data?: BodyInit | null) => boolean>(() => true)
  Object.defineProperty(navigator, "sendBeacon", { configurable: true, writable: true, value: sendBeacon })
  return sendBeacon
}

async function readBeaconEvents(sendBeacon: ReturnType<typeof stubSendBeacon>, callIndex?: number) {
  const calls = callIndex === undefined ? sendBeacon.mock.calls : [sendBeacon.mock.calls[callIndex]!]
  const batches = await Promise.all(
    calls.map((c) => (c[1] as Blob).text().then((t) => JSON.parse(t) as { events: Array<Record<string, unknown>> })),
  )
  return batches.flatMap((b) => b.events)
}

describe("OpenArtifactSheet", () => {
  beforeEach(() => {
    themeState.resolvedTheme = "light"
    vi.stubGlobal("matchMedia", vi.fn(() => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })))
    vi.stubGlobal("IntersectionObserver", class {
      observe = vi.fn()
      disconnect = vi.fn()
      unobserve = vi.fn()
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("validates allowedOrigins, mounts direct static iframe, reveals on load, and toggles fullscreen without remounting", async () => {
    vi.spyOn(apiClient, "apiFetch").mockResolvedValue(viewerTokenFixture("sig1", { staticDirect: true }))

    const onOpenChange = vi.fn()
    renderCommunity(<OpenArtifactSheet page={samplePage} open onOpenChange={onOpenChange} />)

    const frame = await waitFor(() => screen.getByTestId(tid.openArtifactFrame) as HTMLIFrameElement)
    expect(frame.getAttribute("src")).toBe("https://art-launch.alook.page/_p/v1/sig1/index.html?theme=light")
    expect(frame.getAttribute("sandbox")).toBe(OPEN_ARTIFACT_SANDBOX)
    expect(frame.getAttribute("sandbox")).toBe(
      "allow-scripts allow-same-origin allow-downloads allow-popups allow-popups-to-escape-sandbox",
    )
    expect(frame.getAttribute("sandbox")).not.toContain("allow-forms")
    expect(frame.getAttribute("sandbox")).not.toBe(HTML_PREVIEW_SANDBOX)
    expect(frame.getAttribute("allow")).toBe("fullscreen")
    expect(frame.getAttribute("allow")).not.toContain("clipboard-write")
    expect(frame.getAttribute("allow")).not.toContain("clipboard-read")
    expect(frame.getAttribute("referrerpolicy")).toBe("strict-origin")
    expect(screen.getByTestId(tid.publicPageLoading)).toBeTruthy()
    expect(frame.className).toContain("opacity-0")

    fireEvent.load(frame)
    await waitFor(() => {
      expect(screen.queryByTestId(tid.publicPageLoading)).toBeNull()
    })
    expect(frame.className).toContain("opacity-100")

    const sheet = screen.getByTestId(tid.openArtifactSheet)
    expect(sheet.getAttribute("data-fullscreen")).toBe("false")
    fireEvent.click(screen.getByTestId(tid.openArtifactFullscreen))
    expect(sheet.getAttribute("data-fullscreen")).toBe("true")
    expect(screen.getByTestId(tid.openArtifactFrame)).toBe(frame)

    fireEvent.click(screen.getByLabelText("Close page"))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("blocks untrusted origins without mounting an iframe", async () => {
    vi.spyOn(apiClient, "apiFetch").mockResolvedValue(
      viewerTokenFixture("sig", {
        origin: "https://untrusted.example",
        allowedOrigins: ["https://art-launch.alook.page"],
      }),
    )

    const onOpenChange = vi.fn()
    renderCommunity(<OpenArtifactSheet page={samplePage} open onOpenChange={onOpenChange} />)

    const blocked = await waitFor(() => {
      const el = screen.getByTestId(tid.openArtifactStatus)
      expect(el.textContent).toContain("Blocked untrusted page")
      return el
    })
    expect(blocked.querySelector('[data-slot="empty-state-icon"]')).not.toBeNull()
    expect(screen.queryByTestId(tid.openArtifactFrame)).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Close" }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("renders dedicated revoked UI on 404 without mounting an iframe", async () => {
    vi.spyOn(apiClient, "apiFetch").mockRejectedValue(new ApiError("Page not found", 404))

    renderCommunity(<OpenArtifactSheet page={samplePage} open onOpenChange={vi.fn()} />)

    const revoked = await waitFor(() => screen.getByTestId(tid.openArtifactRevoked))
    expect(revoked.textContent).toContain("Access unavailable")
    expect(revoked.querySelector('[data-slot="empty-state-icon"]')).not.toBeNull()
    expect(screen.queryByTestId(tid.openArtifactFrame)).toBeNull()
  })

  it("shows retryable host error on 503 and recovers after clicking Retry", async () => {
    const spy = vi.spyOn(apiClient, "apiFetch")
    spy.mockRejectedValueOnce(new ApiError("Host unavailable", 503))
    spy.mockResolvedValueOnce(viewerTokenFixture("sig2"))

    renderCommunity(<OpenArtifactSheet page={samplePage} open onOpenChange={vi.fn()} />)

    const retryButton = await waitFor(() => screen.getByTestId(tid.openArtifactRetry))
    expect(screen.queryByTestId(tid.openArtifactFrame)).toBeNull()

    fireEvent.click(retryButton)
    const frame = await waitFor(() => screen.getByTestId(tid.openArtifactFrame) as HTMLIFrameElement)
    expect(frame.getAttribute("src")).toBe("https://art-launch.alook.page/_p/v1/sig2/index.html?theme=light")
  })

  it("does not refetch viewer token on window focus or reconnect, and fetches a fresh URL on reopen", async () => {
    const fetchSpy = vi.spyOn(apiClient, "apiFetch")
      .mockResolvedValueOnce(viewerTokenFixture("first"))
      .mockResolvedValueOnce(viewerTokenFixture("second", { expiresAt: "2026-11-27T13:05:00Z" }))

    const onOpenChange = vi.fn()
    const view = renderCommunity(<OpenArtifactSheet page={samplePage} open onOpenChange={onOpenChange} />)

    const initialFrame = await waitFor(() => screen.getByTestId(tid.openArtifactFrame) as HTMLIFrameElement)
    expect(initialFrame.getAttribute("src")).toBe("https://art-launch.alook.page/_p/v1/first/index.html?theme=light")
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    act(() => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
      onlineManager.setOnline(false)
      onlineManager.setOnline(true)
      window.dispatchEvent(new Event("focus"))
      window.dispatchEvent(new Event("online"))
      document.dispatchEvent(new Event("visibilitychange"))
    })

    await act(async () => {
      await Promise.resolve()
    })
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId(tid.openArtifactFrame)).toBe(initialFrame)

    view.rerender(<OpenArtifactSheet page={null} open={false} onOpenChange={onOpenChange} />)
    view.rerender(<OpenArtifactSheet page={samplePage} open onOpenChange={onOpenChange} />)

    const reopenedFrame = await waitFor(() => screen.getByTestId(tid.openArtifactFrame) as HTMLIFrameElement)
    expect(fetchSpy).toHaveBeenCalledTimes(2)
    expect(reopenedFrame.getAttribute("src")).toBe("https://art-launch.alook.page/_p/v1/second/index.html?theme=light")
  })

  it("forwards sourceMessageId to viewer-token and refreshes when switching source messages for the same page", async () => {
    const fetchSpy = vi.spyOn(apiClient, "apiFetch")
      .mockResolvedValueOnce(viewerTokenFixture("msg-a"))
      .mockResolvedValueOnce(viewerTokenFixture("msg-b", { expiresAt: "2026-11-27T13:05:00Z" }))

    const onOpenChange = vi.fn()
    const view = renderCommunity(
      <OpenArtifactSheet page={{ ...samplePage, sourceMessageId: "msg_a" }} open onOpenChange={onOpenChange} />,
    )

    const frameA = await waitFor(() => screen.getByTestId(tid.openArtifactFrame) as HTMLIFrameElement)
    expect(frameA.getAttribute("src")).toBe("https://art-launch.alook.page/_p/v1/msg-a/index.html?theme=light")
    expect(fetchSpy).toHaveBeenNthCalledWith(1, "/api/community/pages/pg_launch/viewer-token", {
      method: "POST",
      body: JSON.stringify({ sourceMessageId: "msg_a" }),
      signal: expect.any(AbortSignal),
    })

    view.rerender(
      <OpenArtifactSheet page={{ ...samplePage, sourceMessageId: "msg_b" }} open onOpenChange={onOpenChange} />,
    )

    await waitFor(() => {
      expect((screen.getByTestId(tid.openArtifactFrame) as HTMLIFrameElement).getAttribute("src"))
        .toBe("https://art-launch.alook.page/_p/v1/msg-b/index.html?theme=light")
    })
    expect(fetchSpy).toHaveBeenNthCalledWith(2, "/api/community/pages/pg_launch/viewer-token", {
      method: "POST",
      body: JSON.stringify({ sourceMessageId: "msg_b" }),
      signal: expect.any(AbortSignal),
    })
  })

  it("shows Share popover only for the page owner, toggles public link on/off, and never shows the public badge", async () => {
    const fetchSpy = vi.spyOn(apiClient, "apiFetch")
      .mockResolvedValueOnce(viewerTokenFixture("sig", { canManageShare: true }))
      .mockResolvedValueOnce({ canManage: true, publicAccess: false, shareUrl: null })
      .mockResolvedValueOnce({ canManage: true, publicAccess: true, shareUrl: "https://alook.page/share-token-123" })
      .mockResolvedValueOnce({ canManage: true, publicAccess: false, shareUrl: null })

    renderCommunity(<OpenArtifactSheet page={samplePage} open onOpenChange={vi.fn()} />)

    const shareTrigger = await waitFor(() => screen.getByTestId(tid.openArtifactShareTrigger))
    expect(screen.queryByTestId(tid.publicPageBadge)).toBeNull()

    fireEvent.click(shareTrigger)
    const toggle = await waitFor(() => screen.getByTestId(tid.openArtifactShareSwitch))
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith("/api/community/pages/pg_launch/share", {
        signal: expect.any(AbortSignal),
      })
    })
    expect(screen.queryByTestId(tid.openArtifactShareUrl)).toBeNull()

    fireEvent.click(toggle)
    const linkBox = await waitFor(() => screen.getByTestId(tid.openArtifactShareUrl))
    expect(linkBox.textContent).toBe("https://alook.page/share-token-123")
    expect(fetchSpy).toHaveBeenCalledWith("/api/community/pages/pg_launch/share", {
      method: "PATCH",
      body: JSON.stringify({ publicAccess: true }),
      signal: undefined,
    })

    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true })
    fireEvent.click(screen.getByTestId(tid.openArtifactShareCopy))
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("https://alook.page/share-token-123")
    })
    expect(screen.getByTestId(tid.openArtifactShareCopy).textContent).toContain("Copied")

    fireEvent.click(toggle)
    await waitFor(() => {
      expect(screen.queryByTestId(tid.openArtifactShareUrl)).toBeNull()
    })
    expect(fetchSpy).toHaveBeenLastCalledWith("/api/community/pages/pg_launch/share", {
      method: "PATCH",
      body: JSON.stringify({ publicAccess: false }),
      signal: undefined,
    })
  })

  it("shows Send to chat only (without Public link) when viewer is not the page owner", async () => {
    const fetchSpy = vi.spyOn(apiClient, "apiFetch")
      .mockResolvedValueOnce(viewerTokenFixture("sig", { canManageShare: false }))

    renderCommunity(<OpenArtifactSheet page={samplePage} open onOpenChange={vi.fn()} />)

    await waitFor(() => screen.getByTestId(tid.openArtifactFrame))
    const shareTrigger = screen.getByTestId(tid.openArtifactShareTrigger)
    expect(screen.queryByTestId(tid.publicPageBadge)).toBeNull()

    fireEvent.click(shareTrigger)
    await waitFor(() => {
      expect(document.querySelector("[data-page-share-send-trigger]")).not.toBeNull()
    })
    expect(screen.queryByTestId(tid.openArtifactShareSwitch)).toBeNull()
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it("consumes a fresh hover-prefetched directUrl on click with 0 extra fetches and fetches fresh on reopen", async () => {
    const expiresAt = new Date(Date.now() + 60_000).toISOString()
    const fetchSpy = vi.spyOn(apiClient, "apiFetch")
      .mockResolvedValueOnce(viewerTokenFixture("sig1", { origin: "https://art-static.alook.page", staticDirect: true, expiresAt }))
      .mockResolvedValueOnce(viewerTokenFixture("sig2", { origin: "https://art-static.alook.page", version: "v2", staticDirect: true, expiresAt }))

    const view = renderCommunity(renderCardAndSheet(samplePage, false))

    fireEvent.pointerEnter(screen.getByTestId(tid.openArtifactCard(samplePage.id)))
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(1)
    })

    view.rerender(renderCardAndSheet(samplePage, true))

    const frame = await waitFor(() => screen.getByTestId(tid.openArtifactFrame) as HTMLIFrameElement)
    expect(frame.getAttribute("src")).toBe("https://art-static.alook.page/_p/v1/sig1/index.html?theme=light")
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    view.rerender(renderCardAndSheet(samplePage, false))
    view.rerender(renderCardAndSheet(samplePage, true))

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(2)
    })
    await waitFor(() => {
      const reopened = screen.getByTestId(tid.openArtifactFrame) as HTMLIFrameElement
      expect(reopened.getAttribute("src")).toBe("https://art-static.alook.page/_p/v2/sig2/index.html?theme=light")
    })
  })

  it("reuses an in-flight hover prefetch promise when clicked before completion (only 1 fetch)", async () => {
    let resolveInFlight!: (value: unknown) => void
    const pendingPromise = new Promise((resolve) => {
      resolveInFlight = resolve
    })
    const expiresAt = new Date(Date.now() + 60_000).toISOString()
    const fetchSpy = vi.spyOn(apiClient, "apiFetch")
      .mockReturnValueOnce(pendingPromise as Promise<never>)
      .mockResolvedValueOnce(viewerTokenFixture("sig2", { origin: "https://art-static.alook.page", version: "v2", staticDirect: true, expiresAt }))

    const view = renderCommunity(renderCardAndSheet(samplePage, false))

    fireEvent.pointerEnter(screen.getByTestId(tid.openArtifactCard(samplePage.id)))
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(1)
    })

    view.rerender(renderCardAndSheet(samplePage, true))
    await act(async () => {
      await Promise.resolve()
    })
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    act(() => {
      resolveInFlight(viewerTokenFixture("sig1", { origin: "https://art-static.alook.page", staticDirect: true, expiresAt }))
    })

    const frame = await waitFor(() => screen.getByTestId(tid.openArtifactFrame) as HTMLIFrameElement)
    expect(frame.getAttribute("src")).toBe("https://art-static.alook.page/_p/v1/sig1/index.html?theme=light")
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    view.rerender(renderCardAndSheet(samplePage, false))
    view.rerender(renderCardAndSheet(samplePage, true))
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(2)
    })
  })

  it("routes Share public link through Tauri opener instead of window.open", async () => {
    const openUrl = vi.fn().mockResolvedValue(undefined)
    const openWindow = vi.fn()
    vi.stubGlobal("open", openWindow)
    Object.defineProperty(window, "__TAURI__", {
      value: { opener: { openUrl } },
      configurable: true,
      writable: true,
    })

    vi.spyOn(apiClient, "apiFetch").mockImplementation(async (url: string) => {
      if (url.includes("/share")) {
        return { canManage: true, publicAccess: true, shareUrl: "https://alook.page/pub_token_123" }
      }
      return viewerTokenFixture("sig", { canManageShare: true })
    })

    try {
      renderCommunity(<OpenArtifactSheet page={samplePage} open onOpenChange={vi.fn()} />)

      await waitFor(() => screen.getByTestId(tid.openArtifactFrame))
      fireEvent.click(screen.getByTestId(tid.openArtifactShareTrigger))
      const openPublicBtn = await waitFor(() => screen.getByTestId(tid.openArtifactShareOpen))
      fireEvent.click(openPublicBtn)

      await waitFor(() => {
        expect(openUrl).toHaveBeenCalledWith("https://alook.page/pub_token_123")
      })
      expect(openWindow).not.toHaveBeenCalled()
    } finally {
      delete (window as Window & { __TAURI__?: unknown }).__TAURI__
    }
  })

  it("opens Markdown Docs directly in editorial Read mode (zero iframe), consumes hover prefetch, enters Edit mode, and recovers from 409 ETag conflicts", async () => {
    const sampleDoc = {
      kind: "alook_page" as const,
      id: "pg_doc_launch",
      type: "docs",
      title: "Launch Architecture",
      excerpt: "Zero Durable Objects.",
    }
    const initialMarkdown = "# Launch Architecture\n\n> [!NOTE]\n> Fast direct R2 read.\n\n## One\n\n## Two\n\n## Three"
    const initialAst = stripLeadingMatchingTitleHeading(markdownToDocJson(initialMarkdown), "Launch Architecture")
    const conflictMarkdown = "# Remote Title\n\nBot updated this."
    const conflictAst = stripLeadingMatchingTitleHeading(markdownToDocJson(conflictMarkdown), "Remote Title")
    const savedMarkdown = "> [!NOTE]\n> Fast direct R2 read.\n\n## One\n\n## Two\n\n## Three\n"
    const savedAst = stripLeadingMatchingTitleHeading(markdownToDocJson(savedMarkdown), "Edited Title")

    const apiSpy = vi.spyOn(apiClient, "apiFetch").mockResolvedValueOnce({
      id: sampleDoc.id,
      type: "docs",
      title: "Launch Architecture",
      markdown: initialMarkdown,
      doc: initialAst,
      headings: extractDocHeadings(initialAst),
      etag: "etag_v1",
      updatedAt: "2026-12-10T12:00:00.000Z",
      canEdit: true,
      canManageShare: true,
    })

    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        jsonResponse({
          error: "Doc was modified by another writer",
          code: "DOC_ETAG_CONFLICT",
          current: {
            title: "Remote Title",
            markdown: conflictMarkdown,
            doc: conflictAst,
            headings: extractDocHeadings(conflictAst),
            etag: "etag_v2",
            updatedAt: "2026-12-10T12:01:00.000Z",
          },
        }, 409),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          id: sampleDoc.id,
          type: "docs",
          title: "Edited Title",
          markdown: savedMarkdown,
          doc: savedAst,
          headings: extractDocHeadings(savedAst),
          etag: "etag_v3",
          updatedAt: "2026-12-10T12:02:00.000Z",
          canEdit: true,
          canManageShare: true,
        }),
      )
    vi.stubGlobal("fetch", fetchMock)

    try {
      const view = renderCommunity(renderCardAndSheet(sampleDoc, false))

      fireEvent.pointerEnter(screen.getByTestId(tid.openArtifactCard(sampleDoc.id)))
      await waitFor(() => {
        expect(apiSpy).toHaveBeenCalledTimes(1)
      })

      view.rerender(renderCardAndSheet(sampleDoc, true))

      const reader = await waitFor(() => screen.getByTestId(tid.docReader))
      expect(reader.textContent).toContain("Fast direct R2 read.")
      expect(reader.querySelectorAll("h1")).toHaveLength(1)
      expect(screen.queryByTestId(tid.openArtifactFrame)).toBeNull()
      expect(screen.queryByTestId(tid.docEditor)).toBeNull()
      expect(screen.getByTestId(tid.docTocTrigger)).not.toBeNull()
      expect(apiSpy).toHaveBeenCalledTimes(1)

      fireEvent.click(screen.getByTestId(tid.docEditButton))
      const titleInput = await waitFor(() => screen.getByTestId(tid.docTitleInput) as HTMLInputElement)
      // Leading matching H1 must be stripped when entering Edit so there is no double title
      expect(screen.getByTestId(tid.docEditor).querySelectorAll("h1")).toHaveLength(0)
      fireEvent.change(titleInput, { target: { value: "Edited Title" } })

      fireEvent.click(screen.getByTestId(tid.docSaveButton))
      const banner = await waitFor(() => screen.getByTestId(tid.docConflictBanner))
      expect(banner.textContent).toContain("Someone else updated this doc")

      fireEvent.click(screen.getByRole("button", { name: "Overwrite with mine" }))
      await waitFor(() => {
        const updatedReader = screen.getByTestId(tid.docReader)
        expect(updatedReader.textContent).toContain("Edited Title")
        expect(updatedReader.querySelectorAll("h1")).toHaveLength(1)
        expect(updatedReader.textContent).not.toContain("Launch Architecture")
      })
      expect(fetchMock).toHaveBeenCalledTimes(2)
      const secondPutBody = JSON.parse(String((fetchMock.mock.calls[1]?.[1] as RequestInit | undefined)?.body ?? "{}")) as {
        title?: string
        markdown?: string
      }
      expect(secondPutBody.title).toBe("Edited Title")
      expect(secondPutBody.markdown).not.toContain("# Launch Architecture")
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("hides top <header> on non-editable Pages and readonly Docs while exposing discreet floating corner actions", async () => {
    vi.spyOn(apiClient, "apiFetch").mockResolvedValueOnce(viewerTokenFixture("sig", { canManageShare: false }))

    const pageView = renderCommunity(<OpenArtifactSheet page={samplePage} open onOpenChange={vi.fn()} />)
    await waitFor(() => screen.getByTestId(tid.openArtifactFrame))
    expect(screen.getByTestId(tid.openArtifactSheet).querySelector("header")).toBeNull()
    expect(screen.getByTestId(tid.sheetCornerActions)).toBeTruthy()
    pageView.unmount()

    const roDoc = { kind: "alook_page" as const, id: "pg_ro_doc", type: "docs", title: "Readonly Spec" }
    const roMd = "# Readonly Spec\n\n## One\n\n## Two\n\n## Three"
    const roAst = stripLeadingMatchingTitleHeading(markdownToDocJson(roMd), "Readonly Spec")
    vi.spyOn(apiClient, "apiFetch").mockResolvedValueOnce({
      id: roDoc.id,
      type: "docs",
      title: "Readonly Spec",
      markdown: roMd,
      doc: roAst,
      headings: extractDocHeadings(roAst),
      etag: "etag_ro",
      updatedAt: "2026-12-16T05:00:00.000Z",
      canEdit: false,
      canManageShare: false,
    })

    renderCommunity(<OpenArtifactSheet page={roDoc} open onOpenChange={vi.fn()} />)
    const roReader = await waitFor(() => screen.getByTestId(tid.docReader))
    expect(screen.getByTestId(tid.openArtifactSheet).querySelector("header")).toBeNull()
    expect(roReader.parentElement?.getAttribute("data-headerless")).toBe("true")
    expect(screen.getByTestId(tid.sheetCornerActions)).toBeTruthy()
    expect(screen.getByTestId(tid.docTocTrigger)).toBeTruthy()
    expect(screen.queryByTestId(tid.docEditButton)).toBeNull()
  })

  it("opens Alook Slides in editable mode with stylized header/theme.css/edit/save and hides header when readonly", async () => {
    const slidesTarget = { kind: "alook_page" as const, id: "pg_slides_1", type: "slides", title: "Q4 Deck" }
    const slidesMd = "<!-- theme: paper -->\n<!-- class: hero-cover -->\n\n# Q4 Deck\n\n---\n\n## Slide Two"

    vi.spyOn(apiClient, "apiFetch").mockResolvedValueOnce({
      id: slidesTarget.id,
      type: "slides",
      title: "Q4 Deck",
      markdown: slidesMd,
      themeCss: ".alook-slide-canvas.hero-cover { --slide-accent: #C84B31; }",
      etag: "sld_v1",
      updatedAt: "2026-12-16T05:00:00.000Z",
      canEdit: true,
      canManageShare: true,
    })

    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        id: slidesTarget.id,
        type: "slides",
        title: "Q4 Deck",
        markdown: "<!-- theme: swiss -->\n<!-- font: serif -->\n<!-- class: hero-cover -->\n\n# Q4 Deck\n\n---\n\n## Slide Two\n",
        etag: "sld_v2",
        updatedAt: "2026-12-16T05:01:00.000Z",
        canEdit: true,
        canManageShare: true,
      }),
    )
    const originalFetch = globalThis.fetch
    vi.stubGlobal("fetch", fetchMock)

    try {
      const view = renderCommunity(<OpenArtifactSheet page={slidesTarget} open onOpenChange={vi.fn()} />)
      await waitFor(() => screen.getByTestId(tid.slidesStage))
      expect(screen.getByTestId(tid.slidesHeader)).toBeTruthy()
      const slidesSheet = screen.getByTestId(tid.openArtifactSheet)
      expect(screen.getByTestId(tid.slidesStage).querySelector(".alook-slide-canvas.hero-cover")).toBeTruthy()
      expect(slidesSheet.querySelector("style[data-slides-custom-theme]")?.textContent).toContain(".hero-cover")

      fireEvent.click(screen.getByTestId(tid.slidesEditButton))
      const slideTitleInput = screen.getByLabelText("Slide title") as HTMLInputElement
      expect(slideTitleInput.value).toBe("Q4 Deck")
      expect((screen.getByLabelText("Slide content") as HTMLTextAreaElement).value).not.toContain("# Q4 Deck")
      const imageTrigger = screen.getByTestId(tid.slidesImageTrigger)
      expect(imageTrigger).toHaveAttribute("aria-label", "Add image")
      expect(imageTrigger).toHaveClass("size-8", "alook-icon-touch")
      fireEvent.click(imageTrigger)
      await waitFor(() => expect(screen.getByText("Slide image")).toBeTruthy())

      const styleTrigger = screen.getByTestId(tid.slidesStyleTrigger)
      expect(styleTrigger).toHaveClass("relative", "size-8", "alook-icon-touch")
      fireEvent.click(styleTrigger)

      const customBtn = await waitFor(() => screen.getByRole("button", { name: /Custom/i }))
      expect(screen.getByRole("button", { name: "Accent #3D67A8" })).toHaveClass("relative", "size-6", "alook-icon-touch")
      const alookLightBtn = screen.getByRole("button", { name: "Alook Light" })
      const paperBtn = screen.getByRole("button", { name: "Paper" })
      const swissBtn = screen.getByRole("button", { name: "Swiss" })
      expect(customBtn.getAttribute("aria-pressed")).toBe("true")
      expect(alookLightBtn.getAttribute("aria-pressed")).toBe("false")
      expect(paperBtn.getAttribute("aria-pressed")).toBe("false")
      expect(slidesSheet.querySelector(".alook-slide-stage")?.getAttribute("data-theme")).toBe("custom")

      // Switching to built-in Swiss disables custom <style> live and marks dirty
      fireEvent.click(swissBtn)
      expect(customBtn.getAttribute("aria-pressed")).toBe("false")
      expect(swissBtn.getAttribute("aria-pressed")).toBe("true")
      expect(slidesSheet.querySelector(".alook-slide-stage")?.getAttribute("data-theme")).toBe("swiss")
      expect(slidesSheet.querySelector("style[data-slides-custom-theme]")).toBeNull()
      expect((screen.getByTestId(tid.slidesSaveButton) as HTMLButtonElement).disabled).toBe(false)

      // Clicking Custom restores custom <style> live and data-theme="custom"
      fireEvent.click(customBtn)
      expect(customBtn.getAttribute("aria-pressed")).toBe("true")
      expect(swissBtn.getAttribute("aria-pressed")).toBe("false")
      expect(slidesSheet.querySelector(".alook-slide-stage")?.getAttribute("data-theme")).toBe("custom")
      expect(slidesSheet.querySelector("style[data-slides-custom-theme]")?.textContent).toContain(".hero-cover")

      // Switch back to Swiss and save -> clears custom themeCss on server
      fireEvent.click(swissBtn)
      fireEvent.click(screen.getByTestId(tid.slidesSaveButton))
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
      const putBody = JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit | undefined)?.body ?? "{}")) as {
        markdown?: string
        themeCss?: string | null
      }
      expect(putBody.themeCss).toBeNull()
      expect(putBody.markdown).toContain("<!-- theme: swiss -->")
      view.unmount()
    } finally {
      vi.stubGlobal("fetch", originalFetch)
    }

    const roSlides = { kind: "alook_page" as const, id: "pg_slides_ro", type: "slides", title: "Readonly Deck" }
    const fifteenSlidesMd = Array.from({ length: 15 }, (_, i) => (i === 0 ? "# Readonly Deck" : `## Slide ${i + 1}`)).join("\n\n---\n\n")
    vi.spyOn(apiClient, "apiFetch").mockResolvedValueOnce({
      id: roSlides.id,
      type: "slides",
      title: "Readonly Deck",
      markdown: fifteenSlidesMd,
      etag: "sld_ro",
      updatedAt: "2026-12-16T05:00:00.000Z",
      canEdit: false,
      canManageShare: false,
    })

    renderCommunity(<OpenArtifactSheet page={roSlides} open onOpenChange={vi.fn()} />)
    await waitFor(() => screen.getByTestId(tid.slidesStage))
    expect(screen.queryByTestId(tid.slidesHeader)).toBeNull()
    expect(screen.getByTestId(tid.openArtifactSheet).querySelector("header")).toBeNull()
    expect(screen.getByTestId(tid.sheetCornerActions)).toBeTruthy()
    const nav = screen.getByRole("navigation", { name: "Slide navigation" })
    expect(nav.textContent).toContain("01 / 15")
    expect(nav.querySelector("span.whitespace-nowrap.shrink-0")?.textContent).toBe("01 / 15")
    expect(nav.querySelector("div.hidden.sm\\:flex")?.querySelectorAll("button")).toHaveLength(15)
    fireEvent.click(screen.getByTestId(tid.slidesNext))
    expect(nav.textContent).toContain("02 / 15")
  })

  it("uploads slide assets with sourceMessageId forwarding and throws ApiError on failure", async () => {
    const { uploadPageAsset } = await import("@/lib/community/media/open-artifact")
    const originalFetch = globalThis.fetch
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({
        path: "./assets/abc.png", name: "abc.png", contentType: "image/png", size: 4, url: "/api/community/pages/p1/assets/abc.png",
      }, 201))
      .mockResolvedValueOnce(jsonResponse({ error: "Too large" }, 413))
    vi.stubGlobal("fetch", fetchMock)
    try {
      const blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: "image/png" })
      const ok = await uploadPageAsset("p1", blob, { sourceMessageId: "msg_9" })
      expect(ok.path).toBe("./assets/abc.png")
      expect(String(fetchMock.mock.calls[0]?.[0])).toBe("/api/community/pages/p1/assets?sourceMessageId=msg_9")
      await expect(uploadPageAsset("p1", blob)).rejects.toThrow("Too large")
    } finally {
      vi.stubGlobal("fetch", originalFetch)
    }
  })

  it("preserves native Alook Doc corner actions and fullscreen inside DesktopPaneItemContext without duplicate close or invented subbar", async () => {
    const { DesktopPaneItemContext } = await import("@/contexts/community/desktop-pane-context")
    const docPage = { kind: "alook_page" as const, id: "pg_embedded_doc", type: "docs", title: "Release Spec" }
    const markdown = "# Release Spec\n\n## Overview\n\nShip cleanly.\n\n## Risks\n\nNone.\n\n## Plan\n\nGo."
    const ast = markdownToDocJson(markdown)
    vi.spyOn(apiClient, "apiFetch").mockResolvedValueOnce({
      id: docPage.id,
      type: "docs",
      title: "Release Spec",
      markdown,
      doc: ast,
      headings: extractDocHeadings(ast),
      etag: "doc_e1",
      updatedAt: "2026-12-18T08:00:00.000Z",
      canEdit: true,
      canManageShare: true,
    })

    const paneClose = vi.fn()
    renderCommunity(
      <DesktopPaneItemContext value={{ active: true, close: paneClose, guard: () => () => {} }}>
        <OpenArtifactSheet page={docPage} open onOpenChange={vi.fn()} />
      </DesktopPaneItemContext>,
    )

    const reader = await waitFor(() => screen.getByTestId(tid.docReader))
    expect(reader.textContent).toContain("Ship cleanly.")
    expect(document.querySelector('[data-slot="desktop-pane-doc-subbar"]')).toBeNull()
    expect(screen.queryByText("Alook Doc")).toBeNull()
    expect(screen.queryByLabelText("Close page")).toBeNull()
    expect(screen.getByTestId(tid.openArtifactFullscreen)).toBeVisible()
    expect(screen.getByTestId(tid.docEditButton)).toBeVisible()

    const sheet = screen.getByTestId(tid.openArtifactSheet)
    expect(sheet).toHaveAttribute("data-fullscreen", "false")
    fireEvent.click(screen.getByTestId(tid.openArtifactFullscreen))
    expect(sheet).toHaveAttribute("data-fullscreen", "true")
  })

  it("tracks page_preview once on prefetched cache hit and does not double-count retries", async () => {
    const sendBeacon = stubSendBeacon()
    const expiresAt = new Date(Date.now() + 60_000).toISOString()

    // Case 1: Hover prefetch -> click cache hit (0 extra fetches) must still emit page_preview once.
    const apiSpy = vi.spyOn(apiClient, "apiFetch")
      .mockResolvedValueOnce(viewerTokenFixture("sig-cache", { origin: "https://art-static.alook.page", staticDirect: true, expiresAt }))
      .mockRejectedValueOnce(new ApiError("Host down", 503))
      .mockResolvedValueOnce(viewerTokenFixture("sig-retry", { staticDirect: true, expiresAt }))
    const view = renderCommunity(renderCardAndSheet(samplePage, false))
    fireEvent.pointerEnter(screen.getByTestId(tid.openArtifactCard(samplePage.id)))
    await waitFor(() => expect(apiSpy).toHaveBeenCalledTimes(1))
    flushAnalyticsEvents()
    expect(sendBeacon).not.toHaveBeenCalled()

    view.rerender(renderCardAndSheet(samplePage, true))
    await waitFor(() => screen.getByTestId(tid.openArtifactFrame))
    expect(apiSpy).toHaveBeenCalledTimes(1)
    flushAnalyticsEvents()
    const cacheEvents = await readBeaconEvents(sendBeacon, 0)
    expect(cacheEvents.filter((e) => e.target === "page_preview")).toHaveLength(1)

    // Case 2: Retry after transient viewer-token failure must not double-count page_preview.
    const retryPage = { ...samplePage, id: "pg_retry_1" }
    view.rerender(<OpenArtifactSheet page={retryPage} open onOpenChange={vi.fn()} />)
    const retryBtn = await waitFor(() => screen.getByTestId(tid.openArtifactRetry))
    fireEvent.click(retryBtn)
    await waitFor(() => expect(apiSpy).toHaveBeenCalledTimes(3))
    flushAnalyticsEvents()
    const retryEvents = await readBeaconEvents(sendBeacon, 1)
    expect(retryEvents.filter((e) => e.target === "page_preview")).toHaveLength(1)
  })

  it("emits page.open ok on iframe load and timeout on 6s reveal fallback", async () => {
    resetAnalyticsFoundationForTests()
    const sendBeacon = stubSendBeacon()
    vi.stubGlobal("requestAnimationFrame", vi.fn((cb: FrameRequestCallback) => {
      cb(0)
      return 1
    }))
    vi.spyOn(apiClient, "apiFetch").mockResolvedValue(viewerTokenFixture("sig-open", { staticDirect: true }))

    startPageOpenTimer(samplePage)
    const view = renderCommunity(<OpenArtifactSheet page={samplePage} open onOpenChange={vi.fn()} />)
    const frame = await waitFor(() => screen.getByTestId(tid.openArtifactFrame))
    fireEvent.load(frame)
    flushAnalyticsEvents()
    const okEvents = await readBeaconEvents(sendBeacon, 0)
    expect(okEvents.find((e) => e.name === "page.open")).toMatchObject({
      kind: "operation", name: "page.open", surface: "page", outcome: "ok", errorCode: "",
    })

    const slowPage = { ...samplePage, id: "pg_slow_timeout" }
    startPageOpenTimer(slowPage)
    view.rerender(<OpenArtifactSheet page={slowPage} open onOpenChange={vi.fn()} />)
    await waitFor(() => screen.getByTestId(tid.openArtifactFrame))
    vi.useFakeTimers()
    try {
      const slowPage2 = { ...slowPage, id: "pg_slow_timeout_2" }
      startPageOpenTimer(slowPage2)
      view.rerender(<OpenArtifactSheet page={slowPage2} open onOpenChange={vi.fn()} />)
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      await act(async () => { await vi.advanceTimersByTimeAsync(6_000) })
    } finally {
      vi.useRealTimers()
    }
    flushAnalyticsEvents()
    const allEvents = await readBeaconEvents(sendBeacon)
    const timeoutEvt = allEvents.find((e) => e.name === "page.open" && e.outcome === "timeout")
    expect(timeoutEvt).toMatchObject({
      kind: "operation", name: "page.open", surface: "page", outcome: "timeout", errorCode: "frame_reveal_timeout",
    })
    resetAnalyticsFoundationForTests()
  })

  it("re-emits page.open across A -> B(unloaded) -> A and close/reopen, and emits error on token failure", async () => {
    resetAnalyticsFoundationForTests()
    const sendBeacon = stubSendBeacon()
    vi.stubGlobal("requestAnimationFrame", vi.fn((cb: FrameRequestCallback) => {
      cb(0)
      return 1
    }))
    const apiSpy = vi.spyOn(apiClient, "apiFetch").mockImplementation(async (url) => {
      const id = String(url).includes("pg_b") ? "b" : "a"
      return viewerTokenFixture(id, { staticDirect: true })
    })

    const pageA = { ...samplePage, id: "pg_a" }
    const pageB = { ...samplePage, id: "pg_b" }
    startPageOpenTimer(pageA)
    const view = renderCommunity(<OpenArtifactSheet page={pageA} open onOpenChange={vi.fn()} />)
    fireEvent.load(await waitFor(() => screen.getByTestId(tid.openArtifactFrame)))

    startPageOpenTimer(pageB)
    view.rerender(<OpenArtifactSheet page={pageB} open onOpenChange={vi.fn()} />)
    await waitFor(() => expect((screen.getByTestId(tid.openArtifactFrame) as HTMLIFrameElement).src).toContain("/b/"))

    startPageOpenTimer(pageA)
    view.rerender(<OpenArtifactSheet page={pageA} open onOpenChange={vi.fn()} />)
    await waitFor(() => expect((screen.getByTestId(tid.openArtifactFrame) as HTMLIFrameElement).src).toContain("/a/"))
    fireEvent.load(screen.getByTestId(tid.openArtifactFrame))

    view.rerender(<OpenArtifactSheet page={pageA} open={false} onOpenChange={vi.fn()} />)
    startPageOpenTimer(pageA)
    view.rerender(<OpenArtifactSheet page={pageA} open onOpenChange={vi.fn()} />)
    fireEvent.load(await waitFor(() => screen.getByTestId(tid.openArtifactFrame)))

    apiSpy.mockRejectedValueOnce(new ApiError("Down", 503))
    const errPage = { ...samplePage, id: "pg_err" }
    startPageOpenTimer(errPage)
    view.rerender(<OpenArtifactSheet page={errPage} open onOpenChange={vi.fn()} />)
    await waitFor(() => screen.getByTestId(tid.openArtifactRetry))

    flushAnalyticsEvents()
    const openEvents = (await readBeaconEvents(sendBeacon)).filter((e) => e.name === "page.open")
    expect(openEvents.map((e) => [e.outcome, e.errorCode])).toEqual([
      ["ok", ""],
      ["ok", ""],
      ["ok", ""],
      ["error", "token_load_failed"],
    ])
    resetAnalyticsFoundationForTests()
  })

  it("starts page.open synchronously on OpenArtifactCard click so child mount emits cold ui.span.fetch and ui.span.ui_paint", async () => {
    resetAnalyticsFoundationForTests()
    const sendBeacon = stubSendBeacon()
    vi.stubGlobal("requestAnimationFrame", vi.fn((cb: FrameRequestCallback) => {
      cb(0)
      return 1
    }))
    vi.spyOn(apiClient, "apiFetch").mockImplementation(async (url) => {
      const id = String(url).includes("pg_card_b") ? "card-b" : "card-a"
      return viewerTokenFixture(id, { staticDirect: true })
    })

    const pageA = { ...samplePage, id: "pg_card_a" }
    const pageB = { ...samplePage, id: "pg_card_b" }

    function CardToSheetHost() {
      const [activePage, setActivePage] = useState<typeof samplePage | null>(null)
      return (
        <>
          <OpenArtifactCard page={pageA} onOpen={(target) => setActivePage(target)} />
          <OpenArtifactCard page={pageB} onOpen={(target) => setActivePage(target)} />
          <OpenArtifactSheet
            page={activePage}
            open={Boolean(activePage)}
            onOpenChange={(next) => { if (!next) setActivePage(null) }}
          />
        </>
      )
    }

    const view = renderCommunity(<CardToSheetHost />)
    fireEvent.click(screen.getByTestId(tid.openArtifactCard(pageA.id)))
    fireEvent.load(await waitFor(() => screen.getByTestId(tid.openArtifactFrame)))
    flushAnalyticsEvents()

    const firstEvents = await readBeaconEvents(sendBeacon, 0)
    const firstPerfNames = firstEvents
      .filter((e) => e.name === "page.open" || String(e.name).startsWith("ui.span."))
      .map((e) => e.name)
    expect(firstPerfNames).toContain("page.open")
    expect(firstPerfNames).toContain("ui.span.fetch")
    expect(firstPerfNames).toContain("ui.span.render")
    expect(firstPerfNames).toContain("ui.span.paint_gpu")
    for (const evt of firstEvents) {
      expect(parseAnalyticsEvent(evt)).not.toBeNull()
    }

    // Clicking page B while page A is mounted preserves page B's timer (page A cleanup must not cancel it).
    sendBeacon.mockClear()
    fireEvent.click(screen.getByTestId(tid.openArtifactCard(pageB.id)))
    await waitFor(() => {
      const iframe = screen.getByTestId(tid.openArtifactFrame) as HTMLIFrameElement
      expect(iframe.src).toContain("/card-b/")
    })
    fireEvent.load(screen.getByTestId(tid.openArtifactFrame))
    flushAnalyticsEvents()
    const secondEvents = await readBeaconEvents(sendBeacon)
    expect(secondEvents.map((e) => e.name)).toEqual(
      expect.arrayContaining(["page.open", "ui.span.fetch", "ui.span.render", "ui.span.paint_gpu"]),
    )
    view.unmount()
    resetAnalyticsFoundationForTests()
  })

  it("renders interactive send confirmation bar without line-clamp truncation (Cancel aborts, Send posts, neutral copy when botName null)", async () => {
    let viewerBotName: string | null = "Cecilia"
    const apiSpy = vi.spyOn(apiClient, "apiFetch").mockImplementation(async (url, init) => {
      const s = String(url)
      if (s.endsWith("/viewer-token")) {
        return {
          embedUrl: "https://art-launch.alook.page/_p/v1/sig-int/index.html",
          directUrl: "https://art-launch.alook.page/_p/v1/sig-int/index.html",
          staticDirect: true,
          contentOrigin: "https://art-launch.alook.page",
          allowedOrigins: ["https://art-launch.alook.page"],
          expiresAt: "2026-12-24T00:00:00Z",
          canManageShare: true,
          canWrite: true,
          canSend: true,
          botName: viewerBotName,
        }
      }
      if (s.endsWith("/send") && init?.method === "POST") {
        return { delivered: true, status: "dispatched", eventId: "bpi_confirmed_1" }
      }
      return {}
    })

    const { unmount } = renderCommunity(<OpenArtifactSheet page={samplePage} open onOpenChange={vi.fn()} />)
    const frame = await waitFor(() => screen.getByTestId(tid.openArtifactFrame) as HTMLIFrameElement)

    const postMessage = vi.fn()
    const fakeFrameWin = { postMessage } as unknown as Window
    Object.defineProperty(frame, "contentWindow", { configurable: true, value: fakeFrameWin })

    const multilineText = "Line 1\nLine 2\nLine 3 trailing instruction"
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: "https://art-launch.alook.page",
        source: fakeFrameWin,
        data: { channel: "alook-page-v1", id: "req_cancel", method: "send", params: { text: multilineText } },
      }))
    })
    const bar = await waitFor(() => screen.getByTestId(tid.openArtifactSendBar))
    expect(bar.textContent).toContain("Notify Cecilia from this page")
    expect(bar.textContent).toContain("Line 3 trailing instruction")
    expect(bar.innerHTML).not.toContain("line-clamp-2")
    expect(bar.innerHTML).toContain("whitespace-pre-wrap")
    fireEvent.click(screen.getByTestId(tid.openArtifactSendCancel))
    await waitFor(() => expect(screen.queryByTestId(tid.openArtifactSendBar)).toBeNull())
    expect(apiSpy.mock.calls.filter(([u]) => String(u).endsWith("/send"))).toHaveLength(0)

    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: "https://art-launch.alook.page",
        source: fakeFrameWin,
        data: { channel: "alook-page-v1", id: "req_send", method: "send", params: { text: "Approved to ship" } },
      }))
    })
    await waitFor(() => screen.getByTestId(tid.openArtifactSendBar))
    fireEvent.click(screen.getByTestId(tid.openArtifactSendConfirm))
    await waitFor(() => expect(screen.queryByTestId(tid.openArtifactSendBar)).toBeNull())
    expect(apiSpy).toHaveBeenCalledWith(
      `/api/community/pages/${samplePage.id}/send`,
      expect.objectContaining({ method: "POST", body: JSON.stringify({ text: "Approved to ship" }) }),
    )
    unmount()

    // Neutral fallback when botName is null (never leaks "bot")
    viewerBotName = null
    renderCommunity(<OpenArtifactSheet page={{ ...samplePage, id: "pg_neutral_copy" }} open onOpenChange={vi.fn()} />)
    const frame2 = await waitFor(() => screen.getByTestId(tid.openArtifactFrame) as HTMLIFrameElement)
    Object.defineProperty(frame2, "contentWindow", { configurable: true, value: fakeFrameWin })
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: "https://art-launch.alook.page",
        source: fakeFrameWin,
        data: { channel: "alook-page-v1", id: "req_neutral", method: "send", params: { text: "Ping" } },
      }))
    })
    const neutralBar = await waitFor(() => screen.getByTestId(tid.openArtifactSendBar))
    expect(neutralBar.textContent).toContain("Send update from this page")
    expect(neutralBar.textContent?.toLowerCase()).not.toContain("bot")
  })

  it("opens type: dashboard natively with zero iframes, surfaces parse errors, and shows revocation error immediately", async () => {
    vi.stubGlobal("ResizeObserver", class { observe = vi.fn(); unobserve = vi.fn(); disconnect = vi.fn() })
    const dashJson = JSON.stringify({
      datasets: {
        k: { columns: [{ key: "q", label: "Q" }, { key: "mrr", label: "MRR", type: "currency" }], rows: [["Q1", 100000], ["Q2", 145000]] },
      },
      widgets: [{ id: "m1", type: "metric", title: "Total MRR", dataset: "k", value: "mrr", compareBy: "q" }],
    })
    const spy = vi.spyOn(apiClient, "apiFetch")
      .mockResolvedValueOnce({
        id: "pg_dash_sheet", type: "dashboard", title: "Live Pulse", markdown: dashJson,
        etag: "dash-etag-1", updatedAt: "2026-12-26T12:00:00.000Z", canEdit: false, canManageShare: true,
      })
      .mockResolvedValueOnce({
        id: "pg_dash_bad", type: "dashboard", title: "Bad", markdown: "{not-json",
        etag: "dash-etag-2", updatedAt: "2026-12-26T12:00:00.000Z", canEdit: false, canManageShare: false,
      })
      .mockRejectedValueOnce(new ApiError("Revoked", 403))
    const okPage = { kind: "alook_page" as const, id: "pg_dash_sheet", type: "dashboard", title: "Live Pulse" }
    const okView = renderCommunity(<OpenArtifactSheet page={okPage} open onOpenChange={vi.fn()} />)
    await waitFor(() => expect(screen.getByText("$145K")).toBeTruthy())
    expect(screen.queryByTestId(tid.openArtifactFrame)).toBeNull()
    expect(screen.getByTestId(tid.openArtifactShareTrigger)).toBeTruthy()
    const sheetHeader = document.querySelector("header")!
    expect(sheetHeader.parentElement).toHaveClass("pt-20", "sm:pt-18", "@xl:pt-18")
    okView.unmount()

    const badView = renderCommunity(
      <OpenArtifactSheet page={{ kind: "alook_page", id: "pg_dash_bad", type: "dashboard", title: "Bad" }} open onOpenChange={vi.fn()} />,
    )
    await waitFor(() => expect(screen.getByText("Couldn't open this dashboard")).toBeTruthy())
    badView.unmount()

    const revokedPage = { kind: "alook_page" as const, id: "pg_dash_revoked", type: "dashboard", title: "Revoked" }
    renderCommunity(<OpenArtifactSheet page={revokedPage} open onOpenChange={vi.fn()} />)
    await waitFor(() => expect(screen.getByTestId(tid.openArtifactRevoked)).toBeTruthy())
    expect(spy).toHaveBeenCalledTimes(3)
  })

  it("renders editable Doc header with sr-only SheetTitle and single-line truncated span, and omits duplicate span when srOnly", async () => {
    const { DesktopPaneItemContext } = await import("@/contexts/community/desktop-pane-context")
    const longTitle = "Alook Employee Avatar — Production Prompt Spec"
    const docMarkdown = `# ${longTitle}\n\n## Overview\n\nBody.\n\n## Details\n\nMore.\n\n## Summary\n\nDone.`
    const docAst = stripLeadingMatchingTitleHeading(markdownToDocJson(docMarkdown), longTitle)
    const docHeadings = extractDocHeadings(docAst)
    const makeDoc = (id: string, etag: string, canEdit: boolean) => ({
      id,
      type: "docs" as const,
      title: longTitle,
      markdown: docMarkdown,
      doc: docAst,
      headings: docHeadings,
      etag,
      updatedAt: "2026-12-29T12:00:00.000Z",
      canEdit,
      canManageShare: canEdit,
    })

    const editablePage = { kind: "alook_page" as const, id: "pg_doc_header_edit", type: "docs", title: longTitle }
    vi.spyOn(apiClient, "apiFetch")
      .mockResolvedValueOnce(makeDoc(editablePage.id, "etag_hdr_1", true))
      .mockResolvedValueOnce(makeDoc("pg_doc_header_ro", "etag_hdr_2", false))
      .mockResolvedValueOnce(makeDoc("pg_doc_header_embedded", "etag_hdr_3", true))

    // 1. Standalone editable Doc: visible single-line <span> + sr-only <SheetTitle>
    const editView = renderCommunity(<OpenArtifactSheet page={editablePage} open onOpenChange={vi.fn()} />)
    await waitFor(() => screen.getByTestId(tid.docReader))
    const header = screen.getByTestId(tid.openArtifactSheet).querySelector("header")
    expect(header).not.toBeNull()
    const srTitle = header?.querySelector('[data-slot="sheet-title"]')
    expect(srTitle?.classList.contains("sr-only")).toBe(true)
    expect(srTitle?.textContent).toBe(longTitle)
    const visibleTitle = header?.querySelector("span.truncate")
    expect(visibleTitle?.textContent).toBe(longTitle)
    expect(visibleTitle).toHaveClass("truncate", "text-sm", "font-medium", "text-foreground")
    expect(visibleTitle).not.toHaveClass("text-balance")
    expect(visibleTitle?.getAttribute("data-slot")).toBeNull()
    editView.unmount()

    // 2. Readonly headerless Doc: srOnly=true emits sr-only SheetTitle without duplicate visible span
    const roView = renderCommunity(
      <OpenArtifactSheet page={{ ...editablePage, id: "pg_doc_header_ro" }} open onOpenChange={vi.fn()} />,
    )
    await waitFor(() => screen.getByTestId(tid.docReader))
    const roSheet = screen.getByTestId(tid.openArtifactSheet)
    expect(roSheet.querySelector("header")).toBeNull()
    const roSrWrapper = roSheet.querySelector("div.sr-only")
    expect(roSrWrapper?.querySelector('[data-slot="sheet-title"]')?.textContent).toBe(longTitle)
    expect(roSrWrapper?.querySelector("span.truncate")).toBeNull()
    roView.unmount()

    // 3. Embedded DesktopPane Doc (read & edit): srOnly=true avoids duplicating visible title span
    const embeddedView = renderCommunity(
      <DesktopPaneItemContext value={{ active: true, close: vi.fn(), guard: () => () => {} }}>
        <OpenArtifactSheet page={{ ...editablePage, id: "pg_doc_header_embedded" }} open onOpenChange={vi.fn()} />
      </DesktopPaneItemContext>,
    )
    await waitFor(() => screen.getByTestId(tid.docReader))
    const embeddedSheet = screen.getByTestId(tid.openArtifactSheet)
    expect(embeddedSheet.querySelector("div.sr-only span.truncate")).toBeNull()
    fireEvent.click(screen.getByTestId(tid.docEditButton))
    await waitFor(() => screen.getByTestId(tid.docTitleInput))
    expect(embeddedSheet.querySelector("header div.sr-only span.truncate")).toBeNull()
    embeddedView.unmount()
  })

  it("sends If-None-Match in fetchDocContent and preserves cached doc on 304", async () => {
    const { fetchDocContent } = await import("@/lib/community/media/open-artifact")
    const cached = {
      id: "pg_dash_304", type: "dashboard" as const, title: "Live Pulse", markdown: "{}",
      etag: "etag-1:abc", updatedAt: "2026-12-26T12:00:00.000Z", canEdit: false, canManageShare: true,
    }
    const spy = vi.spyOn(apiClient, "apiFetch").mockRejectedValueOnce(new ApiError("Not Modified", 304))
    expect(await fetchDocContent("pg_dash_304", { ifNoneMatch: "etag-1:abc", fallback: cached })).toBe(cached)
    expect(spy).toHaveBeenCalledWith(
      "/api/community/pages/pg_dash_304/doc",
      expect.objectContaining({ headers: { "If-None-Match": '"etag-1:abc"' } }),
    )
  })

  it("unifies Page/Dashboard/Doc/Slides onto concentric rounded-full ArtifactActionBar with 0 dividers", async () => {
    const longTitle = "Unified Toolbar Spec"
    const docMd = `# ${longTitle}\n\n## Alpha\n\n## Beta\n\n## Gamma`
    const docAst = stripLeadingMatchingTitleHeading(markdownToDocJson(docMd), longTitle)
    const docHeadings = extractDocHeadings(docAst)

    vi.spyOn(apiClient, "apiFetch").mockResolvedValueOnce({
      id: "pg_unify_doc",
      type: "docs",
      title: longTitle,
      markdown: docMd,
      doc: docAst,
      headings: docHeadings,
      etag: "etag_u1",
      updatedAt: "2026-12-31T10:00:00.000Z",
      canEdit: true,
      canManageShare: true,
    })

    const docView = renderCommunity(
      <OpenArtifactSheet
        page={{ kind: "alook_page", id: "pg_unify_doc", type: "docs", title: longTitle }}
        open
        onOpenChange={vi.fn()}
      />,
    )
    await waitFor(() => screen.getByTestId(tid.docEditButton))
    const docSheet = screen.getByTestId(tid.openArtifactSheet)
    const docHeader = docSheet.querySelector("header")
    expect(docHeader).not.toBeNull()
    expect(docHeader!.className).not.toContain("border-b")

    const docBar = docHeader!.querySelector('[data-slot="artifact-action-bar"]')
    expect(docBar).not.toBeNull()
    expect(docBar).toHaveClass("rounded-full", "bg-popover", "p-1")

    const tocBtn = screen.getByTestId(tid.docTocTrigger)
    const editBtn = screen.getByTestId(tid.docEditButton)
    const shareBtn = screen.getByTestId(tid.openArtifactShareTrigger)
    const closeBtn = screen.getByRole("button", { name: "Close doc" })
    for (const btn of [tocBtn, editBtn, shareBtn, closeBtn]) {
      expect(btn).toHaveClass("rounded-full")
      expect(btn.className).not.toContain("h-11")
      expect(btn.className).not.toContain("size-11")
    }
    expect(shareBtn).toHaveClass("size-8", "alook-btn-touch", "aria-expanded:bg-accent")
    expect(shareBtn.className).not.toContain("max-sm:after:-inset-1.5")
    expect(shareBtn).toHaveAttribute("aria-label", "Share")
    expect(closeBtn).toHaveClass("size-8", "alook-icon-touch")

    fireEvent.click(editBtn)
    const cancelBtn = await waitFor(() => screen.getByTestId(tid.docCancelButton))
    const saveBtn = screen.getByTestId(tid.docSaveButton)
    expect(cancelBtn).toHaveClass("h-8", "rounded-full")
    expect(saveBtn).toHaveClass("h-8", "rounded-full")
    docView.unmount()

    const { ArtifactConflictBanner } = await import("@/components/community/pages/page-loading-overlay")
    const bannerView = renderCommunity(
      <ArtifactConflictBanner
        message="Updated elsewhere"
        saving={false}
        onReload={vi.fn()}
        onOverwrite={vi.fn()}
      />,
    )
    const banner = screen.getByTestId(tid.docConflictBanner)
    expect(banner.className).not.toContain("border-b")
    bannerView.unmount()
  })

  it("opens type: game with localized Opening/Loading copy, live bridge init, and telemetry", async () => {
    resetAnalyticsFoundationForTests()
    const origBeaconDesc = Object.getOwnPropertyDescriptor(navigator, "sendBeacon")
    const sendBeacon = stubSendBeacon()
    vi.stubGlobal("requestAnimationFrame", vi.fn((cb: FrameRequestCallback) => {
      cb(0)
      return 1
    }))

    let resolveToken!: (value: unknown) => void
    const pendingToken = new Promise((resolve) => { resolveToken = resolve })
    const gamePage = {
      kind: "alook_page" as const,
      id: "pg_game_live",
      type: "game",
      title: "Starlight Rally",
    }
    vi.spyOn(apiClient, "apiFetch").mockReturnValueOnce(pendingToken as Promise<never>)

    const onOpenChange = vi.fn()
    try {
      startPageOpenTimer(gamePage)
      const view = renderCommunity(<OpenArtifactSheet page={gamePage} open onOpenChange={onOpenChange} />)

      expect(screen.getByTestId(tid.openArtifactStatus).textContent).toContain("Opening Game")
      const desc = document.querySelector('[data-slot="sheet-description"]')
      expect(desc?.textContent).toBe("Game")

      act(() => {
        resolveToken({
          ...viewerTokenFixture("game-sig", { staticDirect: true, canManageShare: true }),
          canWrite: true,
          canSend: false,
          isLive: true,
          liveTicket: "live_ticket_game_1",
          viewer: { id: "u_player", name: "Gus", avatarUrl: null },
        })
      })

      const frame = await waitFor(() => screen.getByTestId(tid.openArtifactFrame) as HTMLIFrameElement)
      expect(screen.getByTestId(tid.publicPageLoading).textContent).toContain("Loading Game")
      const sheet = screen.getByTestId(tid.openArtifactSheet)
      const header = sheet.querySelector("header")
      expect(header).not.toBeNull()
      expect(header?.querySelector("svg.lucide-gamepad-2")).not.toBeNull()
      expect(header?.textContent).toContain("Starlight Rally")
      expect(header?.nextElementSibling?.contains(frame)).toBe(true)
      expect(screen.queryByTestId(tid.sheetCornerActions)).toBeNull()
      expect(header?.querySelector('[data-slot="artifact-action-bar"]')).not.toBeNull()

      const postMessage = vi.fn()
      const fakeFrameWin = { postMessage } as unknown as Window
      Object.defineProperty(frame, "contentWindow", { configurable: true, value: fakeFrameWin })
      act(() => {
        window.dispatchEvent(new MessageEvent("message", {
          origin: "https://art-launch.alook.page",
          source: fakeFrameWin,
          data: { channel: "alook-page-v1", id: "init_game_1", method: "init", params: {} },
        }))
      })
      expect(postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          channel: "alook-page-v1",
          id: "init_game_1",
          ok: true,
          result: expect.objectContaining({
            pageId: "pg_game_live",
            isLive: true,
            liveTicket: "live_ticket_game_1",
            viewer: { id: "u_player", name: "Gus", avatarUrl: null },
          }),
        }),
        "https://art-launch.alook.page",
      )

      fireEvent.load(frame)
      await waitFor(() => expect(screen.queryByTestId(tid.publicPageLoading)).toBeNull())

      flushAnalyticsEvents()
      const events = await readBeaconEvents(sendBeacon)
      expect(events.find((e) => e.name === "page.open")).toMatchObject({
        kind: "operation",
        name: "page.open",
        surface: "game",
        outcome: "ok",
      })

      fireEvent.click(screen.getByLabelText("Close"))
      expect(onOpenChange).toHaveBeenCalledWith(false)
      view.unmount()

      // Verify zh-CN localization for Opening/Loading, SheetDescription, and Close tooltip
      const globalLocale = globalThis as { __ALOOK_LOCALE__?: string }
      const prevLocale = globalLocale.__ALOOK_LOCALE__
      globalLocale.__ALOOK_LOCALE__ = "zh-CN"
      let resolveZh!: (value: unknown) => void
      const pendingZh = new Promise((resolve) => { resolveZh = resolve })
      vi.spyOn(apiClient, "apiFetch").mockReturnValueOnce(pendingZh as Promise<never>)
      try {
        const zhView = renderCommunity(
          <OpenArtifactSheet page={{ ...gamePage, id: "pg_game_zh" }} open onOpenChange={vi.fn()} />,
        )
        expect(screen.getByTestId(tid.openArtifactStatus).textContent).toContain("正在打开游戏") // cjk-fixture
        expect(document.querySelector('[data-slot="sheet-description"]')?.textContent).toBe("游戏") // cjk-fixture
        expect(screen.getByLabelText("关闭")).toBeTruthy() // cjk-fixture

        act(() => {
          resolveZh(viewerTokenFixture("game-zh", { staticDirect: true }))
        })
        await waitFor(() => screen.getByTestId(tid.openArtifactFrame))
        expect(screen.getByTestId(tid.publicPageLoading).textContent).toContain("正在加载游戏") // cjk-fixture
        zhView.unmount()
      } finally {
        if (prevLocale === undefined) delete globalLocale.__ALOOK_LOCALE__
        else globalLocale.__ALOOK_LOCALE__ = prevLocale
      }
    } finally {
      if (origBeaconDesc) Object.defineProperty(navigator, "sendBeacon", origBeaconDesc)
      else Reflect.deleteProperty(navigator, "sendBeacon")
      resetAnalyticsFoundationForTests()
    }
  })

  it("keeps Escape scoped between iframe, Share popover, and outer Game sheet shell", async () => {
    vi.spyOn(apiClient, "apiFetch")
      .mockResolvedValueOnce(viewerTokenFixture("game-esc", { staticDirect: true, canManageShare: true }))
      .mockResolvedValueOnce({ canManage: true, publicAccess: false, shareUrl: null })

    const onOpenChange = vi.fn()
    const gamePage = { kind: "alook_page" as const, id: "pg_game_esc", type: "game", title: "Pong Arena" }
    renderCommunity(<OpenArtifactSheet page={gamePage} open onOpenChange={onOpenChange} />)

    const frame = await waitFor(() => screen.getByTestId(tid.openArtifactFrame) as HTMLIFrameElement)

    // 1. Escape inside the iframe's own window never bubbles to host Sheet
    const iframeKeyEvent = new KeyboardEvent("keydown", { key: "Escape", bubbles: false, cancelable: true })
    frame.dispatchEvent(iframeKeyEvent)
    expect(onOpenChange).not.toHaveBeenCalled()

    // 2. Escape when Share popover is open closes popover first, keeping Game sheet open
    const shareTrigger = screen.getByTestId(tid.openArtifactShareTrigger)
    fireEvent.click(shareTrigger)
    const shareSwitch = await waitFor(() => screen.getByTestId(tid.openArtifactShareSwitch))
    expect(shareTrigger.getAttribute("aria-expanded")).toBe("true")
    fireEvent.keyDown(shareSwitch, { key: "Escape" })
    await waitFor(() => expect(shareTrigger.getAttribute("aria-expanded")).toBe("false"))
    expect(onOpenChange).not.toHaveBeenCalled()

    // 3. Escape on the outer Sheet shell dismisses the Game sheet cleanly
    const sheet = screen.getByTestId(tid.openArtifactSheet)
    fireEvent.keyDown(sheet, { key: "Escape" })
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(
      false,
      expect.objectContaining({ reason: "escape-key" }),
    ))
  })

  it("disables mobile swipe-to-dismiss on Game sheets while preserving swipe on standard Page sheets", async () => {
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
      matches: query.includes("max-width") || query.includes("hover"),
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })))
    vi.spyOn(apiClient, "apiFetch")
      .mockResolvedValueOnce(viewerTokenFixture("game-swipe", { staticDirect: true }))
      .mockResolvedValueOnce(viewerTokenFixture("page-swipe", { staticDirect: true }))

    const origHitTest = Object.getOwnPropertyDescriptor(document, "elementFromPoint")
    const dispatchTouch = (
      target: Element,
      type: "touchStart" | "touchMove" | "touchEnd",
      x: number,
      y = 120,
    ) => {
      const point = { clientX: x, clientY: y, identifier: 0, target }
      const event = new Event(type.toLowerCase(), { bubbles: true, cancelable: true })
      Object.defineProperties(event, {
        touches: { value: type === "touchEnd" ? [] : [point] },
        changedTouches: { value: [point] },
      })
      fireEvent(target, event)
    }

    try {
      const gameClose = vi.fn()
      const gamePage = { kind: "alook_page" as const, id: "pg_game_swipe", type: "game", title: "Touch Runner" }
      const gameView = renderCommunity(<OpenArtifactSheet page={gamePage} open onOpenChange={gameClose} />)
      await waitFor(() => screen.getByTestId(tid.openArtifactFrame))

      const gameSheet = screen.getByTestId(tid.openArtifactSheet)
      const gameSafeFrame = gameSheet.querySelector<HTMLElement>('[data-slot="sheet-safe-frame"]')!
      const restoreGameGeom = mockElementGeometry(gameSheet, {
        width: 390, height: 600, offsetWidth: 390, offsetHeight: 600, clientWidth: 390, clientHeight: 600,
      })
      Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => gameSafeFrame })
      try {
        dispatchTouch(gameSafeFrame, "touchStart", 40)
        dispatchTouch(gameSafeFrame, "touchMove", 160)
        dispatchTouch(gameSafeFrame, "touchMove", 360)
        expect(gameSheet).not.toHaveAttribute("data-swiping")
        dispatchTouch(gameSafeFrame, "touchEnd", 360)
        expect(gameClose).not.toHaveBeenCalled()
      } finally {
        restoreGameGeom()
        gameView.unmount()
      }

      // Standard Page sheet still admits right-swipe dismissal on mobile
      const pageClose = vi.fn()
      const pageView = renderCommunity(<OpenArtifactSheet page={samplePage} open onOpenChange={pageClose} />)
      await waitFor(() => screen.getByTestId(tid.openArtifactFrame))

      const pageSheet = screen.getByTestId(tid.openArtifactSheet)
      const pageSafeFrame = pageSheet.querySelector<HTMLElement>('[data-slot="sheet-safe-frame"]')!
      const restorePageGeom = mockElementGeometry(pageSheet, {
        width: 390, height: 600, offsetWidth: 390, offsetHeight: 600, clientWidth: 390, clientHeight: 600,
      })
      Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => pageSafeFrame })
      try {
        dispatchTouch(pageSafeFrame, "touchStart", 40)
        dispatchTouch(pageSafeFrame, "touchMove", 160)
        dispatchTouch(pageSafeFrame, "touchMove", 360)
        await waitFor(() => expect(pageSheet).toHaveAttribute("data-swiping"))
        dispatchTouch(pageSafeFrame, "touchEnd", 360)
        await waitFor(() => expect(pageClose).toHaveBeenCalledWith(
          false,
          expect.objectContaining({ reason: "swipe" }),
        ))
      } finally {
        restorePageGeom()
        pageView.unmount()
      }
    } finally {
      if (origHitTest) Object.defineProperty(document, "elementFromPoint", origHitTest)
      else Reflect.deleteProperty(document, "elementFromPoint")
    }
  })

  it("skips sync getBoundingClientRect inside useFlipMorph useLayoutEffect when key is unchanged and animates on key toggle", async () => {
    const { useCallback, useRef } = await import("react")
    const { useFlipMorph } = await import("@/hooks/use-flip-morph")
    vi.stubGlobal("matchMedia", vi.fn(() => ({
      matches: false,
      media: "",
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })))
    let rectCalls = 0
    let boxWidth = 400
    const animateMock = vi.fn(() => ({
      cancel: vi.fn(),
      addEventListener: vi.fn(),
    }))
    function MorphHarness({ expanded }: { expanded: boolean }) {
      const ref = useRef<HTMLDivElement | null>(null)
      useFlipMorph(ref, expanded, true, 240)
      const attach = useCallback((el: HTMLDivElement | null) => {
        ref.current = el
        if (el) {
          el.getBoundingClientRect = () => {
            rectCalls += 1
            return {
              left: 10, top: 20, width: boxWidth, height: 300,
              right: 10 + boxWidth, bottom: 320, x: 10, y: 20,
              toJSON: () => ({}),
            } as DOMRect
          }
          ;(el as unknown as { animate: typeof animateMock }).animate = animateMock
        }
      }, [])
      return <div data-testid="morph-box" ref={attach} />
    }

    const view = renderCommunity(<MorphHarness expanded={false} />)
    const callsAfterMount = rectCalls
    // Re-rendering with unchanged key must NOT force getBoundingClientRect inside useLayoutEffect
    view.rerender(<MorphHarness expanded={false} />)
    expect(rectCalls).toBe(callsAfterMount)
    expect(animateMock).not.toHaveBeenCalled()

    // Toggling key captures new geometry and runs FLIP animation
    boxWidth = 800
    view.rerender(<MorphHarness expanded />)
    expect(rectCalls).toBeGreaterThan(callsAfterMount)
    expect(animateMock).toHaveBeenCalledTimes(1)
    view.unmount()
  })

  it("skips redundant doc hover prefetch when alookDocContentQueryKey already has fresh data", async () => {
    const { renderHook } = await import("@/test/react-dom-harness")
    const { CommunityTestProvider } = await import("@/test/community-owner-fixture")
    const { createCommunityQueryOwner } = await import("@/test/community-query-owner")
    const { ApplicationOwnerProvider, createApplicationOwner } = await import("@/lib/application-owner")
    const {
      alookDocContentQueryKey,
      usePageViewerPrefetchAction,
    } = await import("@/hooks/community/use-page-viewer-prefetch")

    const { client, registry } = await createCommunityQueryOwner("u_prefetch")
    const appOwner = createApplicationOwner("u_prefetch", client)
    const apiSpy = vi.spyOn(apiClient, "apiFetch").mockResolvedValue({
      id: "pg_fresh_doc",
      type: "docs",
      title: "Fresh",
      markdown: "# Fresh",
      etag: "e_fresh",
      updatedAt: "2027-01-02T00:00:00.000Z",
      canEdit: false,
      canManageShare: false,
    })
    client.setQueryData(alookDocContentQueryKey(appOwner, "pg_fresh_doc"), {
      id: "pg_fresh_doc",
      type: "docs",
      title: "Fresh",
      markdown: "# Fresh",
      etag: "e_fresh",
      updatedAt: "2027-01-02T00:00:00.000Z",
      canEdit: false,
      canManageShare: false,
    })

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <CommunityTestProvider client={client} registry={registry} userId="u_prefetch">
        <ApplicationOwnerProvider owner={appOwner}>{children}</ApplicationOwnerProvider>
      </CommunityTestProvider>
    )
    const hook = renderHook(() => usePageViewerPrefetchAction("pg_fresh_doc", undefined, "docs"), { wrapper })
    act(() => {
      hook.result.current()
    })
    await Promise.resolve()
    expect(apiSpy).not.toHaveBeenCalled()
    hook.unmount()
  })

  it("reveals SDK pages early on frame.ready/init before onLoad and avoids warm ui.span.chunk stamp", async () => {
    resetAnalyticsFoundationForTests()
    const sendBeacon = stubSendBeacon()
    vi.stubGlobal("requestAnimationFrame", vi.fn((cb: FrameRequestCallback) => {
      cb(0)
      return 1
    }))
    let resolveToken: ((value: ReturnType<typeof viewerTokenFixture>) => void) | null = null
    vi.spyOn(apiClient, "apiFetch").mockImplementationOnce(
      () => new Promise((resolve) => { resolveToken = resolve }),
    )

    // Ensure lazy sheet chunk is already loaded (warm chunk) before opening
    const { preloadOpenArtifactSheet } = await import("./open-artifact-lazy")
    await preloadOpenArtifactSheet()

    const sdkPage = { ...samplePage, id: "pg_sdk_early" }
    startPageOpenTimer(sdkPage)
    const view = renderCommunity(<OpenArtifactSheet page={sdkPage} open onOpenChange={vi.fn()} />)
    await waitFor(() => expect(resolveToken).not.toBeNull())
    act(() => { resolveToken!(viewerTokenFixture("sig-early", { staticDirect: true })) })

    const frame = (await waitFor(() => screen.getByTestId(tid.openArtifactFrame))) as HTMLIFrameElement
    expect(frame.className).toContain("opacity-0")
    expect(screen.getByTestId(tid.publicPageLoading)).toBeInTheDocument()

    // Hostile origin frame.ready must be ignored
    const fakeWin = { postMessage: vi.fn() } as unknown as Window
    Object.defineProperty(frame, "contentWindow", { configurable: true, value: fakeWin })
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: "https://evil.example",
        source: fakeWin,
        data: { channel: "alook-page-v1", event: "frame.ready" },
      }))
    })
    expect(frame.className).toContain("opacity-0")

    // Trusted origin frame.ready reveals iframe immediately BEFORE <iframe onLoad> fires
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: "https://art-launch.alook.page",
        source: fakeWin,
        data: { channel: "alook-page-v1", event: "frame.ready" },
      }))
    })
    expect(frame.className).toContain("opacity-100")
    expect(screen.queryByTestId(tid.publicPageLoading)).toBeNull()

    // Subsequent iframe onLoad must be a no-op (no duplicate page.open)
    fireEvent.load(frame)
    flushAnalyticsEvents()
    const events = await readBeaconEvents(sendBeacon, 0)
    expect(events.filter((e) => e.name === "page.open")).toHaveLength(1)
    expect(events.map((e) => e.name)).toContain("ui.span.fetch")
    // Warm chunk + async viewer-token MUST NOT falsely emit ui.span.chunk
    expect(events.map((e) => e.name)).not.toContain("ui.span.chunk")

    // Also verify SDK `init` reveals before onLoad
    sendBeacon.mockClear()
    const initPage = { ...samplePage, id: "pg_sdk_init" }
    vi.spyOn(apiClient, "apiFetch").mockResolvedValueOnce(viewerTokenFixture("sig-init", { staticDirect: true }))
    startPageOpenTimer(initPage)
    view.rerender(<OpenArtifactSheet page={initPage} open onOpenChange={vi.fn()} />)
    const frame2 = (await waitFor(() => screen.getByTestId(tid.openArtifactFrame))) as HTMLIFrameElement
    const fakeWin2 = { postMessage: vi.fn() } as unknown as Window
    Object.defineProperty(frame2, "contentWindow", { configurable: true, value: fakeWin2 })
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: "https://art-launch.alook.page",
        source: fakeWin2,
        data: { channel: "alook-page-v1", id: "r1", method: "init", params: {} },
      }))
    })
    expect(frame2.className).toContain("opacity-100")
    expect(fakeWin2.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ channel: "alook-page-v1", id: "r1", ok: true }),
      "https://art-launch.alook.page",
    )
    view.unmount()
    resetAnalyticsFoundationForTests()
  })

  it("bounds DocTocPopover with flex ScrollArea, overflow-hidden popover, and leading-snug items", async () => {
    const md = [
      "# Long TOC Spec",
      ...Array.from({ length: 16 }, (_, i) => `\n## Section ${i + 1}\n\nParagraph ${i + 1}.`),
    ].join("\n")
    const docAst = stripLeadingMatchingTitleHeading(markdownToDocJson(md), "Long TOC Spec")
    const headings = extractDocHeadings(docAst)
    vi.spyOn(apiClient, "apiFetch").mockResolvedValueOnce({
      id: "pg_long_toc_dom",
      type: "docs",
      title: "Long TOC Spec",
      markdown: md,
      doc: docAst,
      headings,
      etag: "etag_toc_dom",
      updatedAt: "2027-01-02T09:00:00.000Z",
      canEdit: true,
      canManageShare: true,
    })

    const view = renderCommunity(
      <OpenArtifactSheet
        page={{ kind: "alook_page", id: "pg_long_toc_dom", type: "docs", title: "Long TOC Spec" }}
        open
        onOpenChange={vi.fn()}
      />,
    )

    const tocTrigger = await waitFor(() => screen.getByTestId(tid.docTocTrigger))
    fireEvent.click(tocTrigger)

    const popover = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-slot="popover-content"]')
      expect(el).not.toBeNull()
      return el!
    })
    expect(popover).toHaveClass("overflow-hidden")

    const scrollRoot = popover.querySelector<HTMLElement>('[data-slot="scroll-area"]')
    const scrollViewport = popover.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')
    expect(scrollRoot).not.toBeNull()
    expect(scrollViewport).not.toBeNull()
    expect(scrollRoot!).toHaveClass("flex", "min-h-0", "flex-col", "max-h-[min(18rem,calc(100dvh-8rem))]")
    expect(scrollViewport!).toHaveClass("h-auto", "min-h-0", "min-w-0", "flex-auto")

    const buttons = popover.querySelectorAll<HTMLButtonElement>("li button")
    expect(buttons).toHaveLength(16)
    expect(buttons[0]!).toHaveClass("leading-snug", "truncate")

    const targetHeading = document.getElementById(headings[0]!.id)
    expect(targetHeading).not.toBeNull()
    const scrollIntoView = vi.fn()
    targetHeading!.scrollIntoView = scrollIntoView
    fireEvent.click(buttons[0]!)
    await waitFor(() => {
      expect(document.querySelector('[data-slot="popover-content"]')).toBeNull()
    })
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "start" })
    view.unmount()
  })

  it("syncs Game sheet header and safe-area surface color with contrast tones, resets on switch/retry, and preserves standard HTML pages", async () => {
    const fetchSpy = vi.spyOn(apiClient, "apiFetch")
      .mockResolvedValueOnce(viewerTokenFixture("game-a", { staticDirect: true, canManageShare: true }))
      .mockResolvedValueOnce(viewerTokenFixture("game-b", { staticDirect: true, canManageShare: true }))
      .mockResolvedValueOnce(viewerTokenFixture("html-page", { staticDirect: true, canManageShare: true }))

    const gameA = { kind: "alook_page" as const, id: "pg_game_a", type: "game", title: "T-Rex Runner" }
    const gameB = { kind: "alook_page" as const, id: "pg_game_b", type: "game", title: "Aurora Drift" }
    const view = renderCommunity(<OpenArtifactSheet page={gameA} open onOpenChange={vi.fn()} />)

    const frameA = (await waitFor(() => screen.getByTestId(tid.openArtifactFrame))) as HTMLIFrameElement
    const sheetA = screen.getByTestId(tid.openArtifactSheet)
    const headerA = sheetA.querySelector("header")!
    expect(headerA).not.toBeNull()
    expect(headerA.getAttribute("data-surface-tone")).toBeNull()
    expect(headerA.style.backgroundColor).toBe("")
    expect(sheetA.style.backgroundColor).toBe("")

    const fakeWinA = { postMessage: vi.fn() } as unknown as Window
    Object.defineProperty(frameA, "contentWindow", { configurable: true, value: fakeWinA })

    // Light game (#ffffff) applies seamless white to sheet container + header and switches to dark ink
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: "https://art-launch.alook.page",
        source: fakeWinA,
        data: { channel: "alook-page-v1", event: "frame.ready", backgroundColor: "#ffffff" },
      }))
    })
    expect(headerA.getAttribute("data-surface-tone")).toBe("light")
    expect(headerA.style.backgroundColor).toBe("rgb(255, 255, 255)")
    expect(sheetA.style.backgroundColor).toBe("rgb(255, 255, 255)")
    expect(headerA.style.getPropertyValue("--foreground")).toBe("#171717")
    expect(headerA.querySelector("span.truncate")).toHaveClass("text-neutral-900")
    expect(headerA.querySelector('[data-slot="artifact-action-bar"]')).toHaveClass("bg-white/80")

    // Dark theme update (#0f172a) flips to white ink and dark-surface translucent capsule
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: "https://art-launch.alook.page",
        source: fakeWinA,
        data: { channel: "alook-page-v1", event: "frame.theme", backgroundColor: "#0f172a" },
      }))
    })
    expect(headerA.getAttribute("data-surface-tone")).toBe("dark")
    expect(headerA.style.backgroundColor).toBe("rgb(15, 23, 42)")
    expect(sheetA.style.backgroundColor).toBe("rgb(15, 23, 42)")
    expect(headerA.style.getPropertyValue("--foreground")).toBe("#ffffff")
    expect(headerA.querySelector("span.truncate")).toHaveClass("text-white")
    expect(headerA.querySelector('[data-slot="artifact-action-bar"]')).toHaveClass("bg-white/12")

    // Transparent/gradient update reverts cleanly to native bg-background fallback
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: "https://art-launch.alook.page",
        source: fakeWinA,
        data: { channel: "alook-page-v1", event: "frame.theme", backgroundColor: "rgba(0, 0, 0, 0)" },
      }))
    })
    expect(headerA.getAttribute("data-surface-tone")).toBeNull()
    expect(headerA.style.backgroundColor).toBe("")
    expect(sheetA.style.backgroundColor).toBe("")

    // Re-apply dark color, then switch to gameB -> zero color bleed across games
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: "https://art-launch.alook.page",
        source: fakeWinA,
        data: { channel: "alook-page-v1", event: "frame.theme", backgroundColor: "#0f172a" },
      }))
    })
    expect(headerA.getAttribute("data-surface-tone")).toBe("dark")

    view.rerender(<OpenArtifactSheet page={gameB} open onOpenChange={vi.fn()} />)
    await waitFor(() => expect(screen.getByTestId(tid.openArtifactFrame)).toBeInTheDocument())
    const sheetB = screen.getByTestId(tid.openArtifactSheet)
    const headerB = sheetB.querySelector("header")!
    expect(headerB.getAttribute("data-surface-tone")).toBeNull()
    expect(headerB.style.backgroundColor).toBe("")
    expect(sheetB.style.backgroundColor).toBe("")

    // Standard HTML page keeps floating ArtifactCornerActions with no header and ignores frame.theme
    view.rerender(<OpenArtifactSheet page={samplePage} open onOpenChange={vi.fn()} />)
    const htmlFrame = (await waitFor(() => screen.getByTestId(tid.openArtifactFrame))) as HTMLIFrameElement
    const htmlSheet = screen.getByTestId(tid.openArtifactSheet)
    expect(htmlSheet.querySelector("header")).toBeNull()
    expect(screen.getByTestId(tid.sheetCornerActions)).toBeTruthy()
    const fakeHtmlWin = { postMessage: vi.fn() } as unknown as Window
    Object.defineProperty(htmlFrame, "contentWindow", { configurable: true, value: fakeHtmlWin })
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: "https://art-launch.alook.page",
        source: fakeHtmlWin,
        data: { channel: "alook-page-v1", event: "frame.theme", backgroundColor: "#0f172a" },
      }))
    })
    expect(htmlSheet.style.backgroundColor).toBe("")
    expect(fetchSpy).toHaveBeenCalledTimes(3)
    view.unmount()
  })

  it("renders a right-aligned titleless in-flow header with auto surface color for embedded Game Desktop Side Panels", async () => {
    const { DesktopPaneItemContext } = await import("@/contexts/community/desktop-pane-context")
    vi.spyOn(apiClient, "apiFetch").mockResolvedValueOnce(
      viewerTokenFixture("game-embedded", { staticDirect: true, canManageShare: true }),
    )
    const gamePage = { kind: "alook_page" as const, id: "pg_game_pane", type: "game", title: "Starlight Rally" }
    renderCommunity(
      <DesktopPaneItemContext value={{ active: true, close: vi.fn(), guard: () => () => {} }}>
        <OpenArtifactSheet page={gamePage} open onOpenChange={vi.fn()} />
      </DesktopPaneItemContext>,
    )

    const frame = (await waitFor(() => screen.getByTestId(tid.openArtifactFrame))) as HTMLIFrameElement
    const sheet = screen.getByTestId(tid.openArtifactSheet)
    const header = sheet.querySelector("header")!
    expect(header).not.toBeNull()
    expect(header).toHaveClass("justify-end")
    expect(header.querySelector("span.truncate")).toBeNull()
    expect(header.querySelector("svg.lucide-gamepad-2")).toBeNull()
    expect(header.nextElementSibling?.contains(frame)).toBe(true)
    expect(screen.getByTestId(tid.openArtifactShareTrigger)).toBeTruthy()
    expect(screen.getByTestId(tid.openArtifactFullscreen)).toBeTruthy()
    expect(screen.queryByLabelText("Close")).toBeNull()

    const fakeWin = { postMessage: vi.fn() } as unknown as Window
    Object.defineProperty(frame, "contentWindow", { configurable: true, value: fakeWin })
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: "https://art-launch.alook.page",
        source: fakeWin,
        data: { channel: "alook-page-v1", event: "frame.ready", backgroundColor: "#0f172a" },
      }))
    })
    expect(header.getAttribute("data-surface-tone")).toBe("dark")
    expect(header.style.backgroundColor).toBe("rgb(15, 23, 42)")
  })

  it("retains Game surface color during close exit animation and clears it immediately on Retry", async () => {
    vi.spyOn(apiClient, "apiFetch")
      .mockResolvedValueOnce(viewerTokenFixture("game-exit-1", { staticDirect: true, canManageShare: true }))
      .mockRejectedValueOnce(new ApiError("Host unavailable", 503))
      .mockResolvedValueOnce(viewerTokenFixture("game-exit-2", { staticDirect: true, canManageShare: true }))

    let queryClientRef: ReturnType<typeof useApplicationOwner>["queryClient"] | null = null
    function Harness({ open }: { open: boolean }) {
      const owner = useApplicationOwner()
      useEffect(() => {
        queryClientRef = owner.queryClient
      }, [owner.queryClient])
      return (
        <OpenArtifactSheet
          page={{ kind: "alook_page", id: "pg_game_exit_retry", type: "game", title: "Starlight Rally" }}
          open={open}
          onOpenChange={vi.fn()}
        />
      )
    }

    const view = renderCommunity(<Harness open />)
    const frame = (await waitFor(() => screen.getByTestId(tid.openArtifactFrame))) as HTMLIFrameElement
    const sheet = screen.getByTestId(tid.openArtifactSheet)
    const header = sheet.querySelector("header")!
    const fakeWin = { postMessage: vi.fn() } as unknown as Window
    Object.defineProperty(frame, "contentWindow", { configurable: true, value: fakeWin })

    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: "https://art-launch.alook.page",
        source: fakeWin,
        data: { channel: "alook-page-v1", event: "frame.ready", backgroundColor: "#0f172a" },
      }))
    })
    expect(sheet.style.backgroundColor).toBe("rgb(15, 23, 42)")
    expect(header.style.backgroundColor).toBe("rgb(15, 23, 42)")
    expect(header.getAttribute("data-surface-tone")).toBe("dark")

    // 1. Force a 503 refetch failure while dark surface is active, then click Retry -> clears surface color immediately
    await act(async () => {
      await queryClientRef!.refetchQueries()
    })
    const retryButton = await waitFor(() => screen.getByTestId(tid.openArtifactRetry))
    fireEvent.click(retryButton)

    expect(sheet.style.backgroundColor).toBe("")
    expect(header.style.backgroundColor).toBe("")
    expect(header.getAttribute("data-surface-tone")).toBeNull()

    const recoveredFrame = (await waitFor(() => screen.getByTestId(tid.openArtifactFrame))) as HTMLIFrameElement
    expect(recoveredFrame.getAttribute("src")).toContain("game-exit-2")
    expect(sheet.style.backgroundColor).toBe("")
    expect(header.style.backgroundColor).toBe("")

    // 2. Re-apply dark surface on recovered frame, then close -> retains dark color during exit animation (no white flash)
    const fakeRecoveredWin = { postMessage: vi.fn() } as unknown as Window
    Object.defineProperty(recoveredFrame, "contentWindow", { configurable: true, value: fakeRecoveredWin })
    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: "https://art-launch.alook.page",
        source: fakeRecoveredWin,
        data: { channel: "alook-page-v1", event: "frame.ready", backgroundColor: "#0f172a" },
      }))
    })
    expect(sheet.style.backgroundColor).toBe("rgb(15, 23, 42)")
    expect(header.style.backgroundColor).toBe("rgb(15, 23, 42)")

    view.rerender(<Harness open={false} />)
    expect(sheet.style.backgroundColor).toBe("rgb(15, 23, 42)")
    expect(header.style.backgroundColor).toBe("rgb(15, 23, 42)")
    expect(header.getAttribute("data-surface-tone")).toBe("dark")
    view.unmount()
  })
})
