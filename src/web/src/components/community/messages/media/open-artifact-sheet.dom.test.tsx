import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { focusManager, onlineManager } from "@tanstack/react-query"
import { act, fireEvent, screen, waitFor } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import { ApiError } from "@/lib/errors"
import * as apiClient from "@/lib/api/client"
import { HTML_PREVIEW_SANDBOX } from "@/lib/community/media/html-preview-policy"
import { OPEN_ARTIFACT_HOST_PROTOCOL, OPEN_ARTIFACT_SANDBOX } from "@/lib/community/media/open-artifact-policy"
import { tid } from "@/lib/community/testids"
import { MessageOpenArtifactCard } from "./open-artifact-card"
import { OpenArtifactSheet } from "./open-artifact-sheet"

const themeState = vi.hoisted(() => ({ resolvedTheme: "light" as "light" | "dark" }))

vi.mock("next-themes", () => ({
  useTheme: () => ({ resolvedTheme: themeState.resolvedTheme }),
}))

const samplePage = {
  kind: "alook_page" as const,
  id: "pg_launch",
  type: "slides",
  title: "Q4 Product Deck",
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

  it("validates allowedOrigins, mounts iframe, toggles fullscreen without remounting, and syncs host_hello theme", async () => {
    vi.spyOn(apiClient, "apiFetch").mockResolvedValue({
      embedUrl: "https://oa.alook.ai/a/pg_launch?v=1",
      allowedOrigins: ["https://oa.alook.ai"],
      expiresAt: "2026-11-27T13:00:00Z",
    })

    const onOpenChange = vi.fn()
    const view = renderCommunity(
      <OpenArtifactSheet page={samplePage} open onOpenChange={onOpenChange} />,
    )

    const frame = await waitFor(() => screen.getByTestId(tid.openArtifactFrame) as HTMLIFrameElement)
    expect(frame.getAttribute("src")).toBe("https://oa.alook.ai/a/pg_launch?v=1")
    expect(frame.getAttribute("sandbox")).toBe(OPEN_ARTIFACT_SANDBOX)
    expect(frame.getAttribute("sandbox")).not.toBe(HTML_PREVIEW_SANDBOX)

    const sheet = screen.getByTestId(tid.openArtifactSheet)
    expect(sheet.getAttribute("data-fullscreen")).toBe("false")
    fireEvent.click(screen.getByTestId(tid.openArtifactFullscreen))
    expect(sheet.getAttribute("data-fullscreen")).toBe("true")
    expect(screen.getByTestId(tid.openArtifactFrame)).toBe(frame)

    const postMessage = vi.fn()
    const fakeWindow = { postMessage } as unknown as Window
    Object.defineProperty(frame, "contentWindow", { value: fakeWindow, configurable: true })

    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: "https://evil.example",
        source: fakeWindow,
        data: { openArtifact: "shell_hello", version: "1", protocol: 1, artifact: "p", id: "pg_launch", title: "Deck", type: "slides" },
      }))
    })
    expect(postMessage).not.toHaveBeenCalled()

    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: "https://oa.alook.ai",
        source: fakeWindow,
        data: { openArtifact: "shell_hello", version: "1", protocol: 1, artifact: "p", id: "pg_launch", title: "Deck", type: "slides" },
      }))
    })
    expect(postMessage).toHaveBeenCalledWith(
      {
        openArtifact: "host_hello",
        protocol: OPEN_ARTIFACT_HOST_PROTOCOL,
        caps: { toolbar: true, switcher: true },
        theme: expect.objectContaining({
          scheme: "light",
          packId: "technostalgia",
          variables: expect.any(Object),
        }),
      },
      "https://oa.alook.ai",
    )

    themeState.resolvedTheme = "dark"
    view.rerender(
      <OpenArtifactSheet page={samplePage} open onOpenChange={onOpenChange} />,
    )

    await waitFor(() => {
      expect(postMessage).toHaveBeenLastCalledWith(
        {
          openArtifact: "host_hello",
          protocol: OPEN_ARTIFACT_HOST_PROTOCOL,
          caps: { toolbar: true, switcher: true },
          theme: expect.objectContaining({
            scheme: "dark",
            packId: "technostalgia",
            variables: expect.any(Object),
          }),
        },
        "https://oa.alook.ai",
      )
    })
  })

  it("blocks untrusted origins without mounting an iframe", async () => {
    vi.spyOn(apiClient, "apiFetch").mockResolvedValue({
      embedUrl: "https://untrusted.example/a/pg_launch",
      allowedOrigins: ["https://oa.alook.ai"],
      expiresAt: "2026-11-27T13:00:00Z",
    })

    renderCommunity(
      <OpenArtifactSheet page={samplePage} open onOpenChange={vi.fn()} />,
    )

    await waitFor(() => {
      expect(screen.getByTestId(tid.openArtifactStatus).textContent).toContain("Blocked untrusted page")
    })
    expect(screen.queryByTestId(tid.openArtifactFrame)).toBeNull()
  })

  it("renders dedicated revoked UI on 404 without mounting an iframe", async () => {
    vi.spyOn(apiClient, "apiFetch").mockRejectedValue(new ApiError("Page not found", 404))

    renderCommunity(
      <OpenArtifactSheet page={samplePage} open onOpenChange={vi.fn()} />,
    )

    const revoked = await waitFor(() => screen.getByTestId(tid.openArtifactRevoked))
    expect(revoked.textContent).toContain("Access unavailable")
    expect(screen.queryByTestId(tid.openArtifactFrame)).toBeNull()
  })

  it("shows retryable host error on 503 and recovers after clicking Retry", async () => {
    const spy = vi.spyOn(apiClient, "apiFetch")
    spy.mockRejectedValueOnce(new ApiError("Host unavailable", 503))
    spy.mockResolvedValueOnce({
      embedUrl: "https://oa.alook.ai/a/pg_launch?retry=1",
      allowedOrigins: ["https://oa.alook.ai"],
      expiresAt: "2026-11-27T13:00:00Z",
    })

    renderCommunity(
      <OpenArtifactSheet page={samplePage} open onOpenChange={vi.fn()} />,
    )

    const retryButton = await waitFor(() => screen.getByTestId(tid.openArtifactRetry))
    expect(screen.queryByTestId(tid.openArtifactFrame)).toBeNull()

    fireEvent.click(retryButton)
    const frame = await waitFor(() => screen.getByTestId(tid.openArtifactFrame) as HTMLIFrameElement)
    expect(frame.getAttribute("src")).toBe("https://oa.alook.ai/a/pg_launch?retry=1")
  })

  it("guards closing when leaveLosesWork is reported and exposes no Sheet comment button", async () => {
    const fetchSpy = vi.spyOn(apiClient, "apiFetch")
    fetchSpy.mockResolvedValueOnce({
      embedUrl: "https://oa.alook.ai/a/pg_launch",
      allowedOrigins: ["https://oa.alook.ai"],
      expiresAt: "2026-11-27T13:00:00Z",
    })

    const onOpenChange = vi.fn()
    renderCommunity(
      <OpenArtifactSheet page={samplePage} open onOpenChange={onOpenChange} />,
    )

    const frame = await waitFor(() => screen.getByTestId(tid.openArtifactFrame) as HTMLIFrameElement)
    const fakeWindow = { postMessage: vi.fn() } as unknown as Window
    Object.defineProperty(frame, "contentWindow", { value: fakeWindow, configurable: true })

    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: "https://oa.alook.ai",
        source: fakeWindow,
        data: { openArtifact: "saved", state: "unsaved", leaveLosesWork: true },
      }))
    })

    expect(screen.getByTestId(tid.openArtifactStatus).textContent).toContain("Unsaved changes")
    expect(screen.queryByRole("button", { name: /comment/i })).toBeNull()
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByLabelText("Close page"))
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(screen.getByText("Unsaved changes may be lost if you close now.")).toBeTruthy()
    fireEvent.click(screen.getByText("Close anyway"))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("resets stale leaveLosesWork and confirmClose state when switching to another page while open", async () => {
    const fetchSpy = vi.spyOn(apiClient, "apiFetch")
    fetchSpy.mockResolvedValueOnce({
      embedUrl: "https://oa.alook.ai/a/pg_launch",
      allowedOrigins: ["https://oa.alook.ai"],
      expiresAt: "2026-11-27T13:00:00Z",
    })
    fetchSpy.mockResolvedValueOnce({
      embedUrl: "https://oa.alook.ai/a/pg_next",
      allowedOrigins: ["https://oa.alook.ai"],
      expiresAt: "2026-11-27T13:05:00Z",
    })

    const onOpenChange = vi.fn()
    const view = renderCommunity(
      <OpenArtifactSheet page={samplePage} open onOpenChange={onOpenChange} />,
    )

    const frame = await waitFor(() => screen.getByTestId(tid.openArtifactFrame) as HTMLIFrameElement)
    const fakeWindow = { postMessage: vi.fn() } as unknown as Window
    Object.defineProperty(frame, "contentWindow", { value: fakeWindow, configurable: true })

    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: "https://oa.alook.ai",
        source: fakeWindow,
        data: { openArtifact: "saved", state: "unsaved", leaveLosesWork: true },
      }))
    })

    fireEvent.click(screen.getByLabelText("Close page"))
    expect(screen.getByText("Unsaved changes may be lost if you close now.")).toBeTruthy()

    const nextPage = { kind: "alook_page" as const, id: "pg_next", type: "doc", title: "Next Brief" }
    view.rerender(<OpenArtifactSheet page={nextPage} open onOpenChange={onOpenChange} />)

    await waitFor(() => {
      expect((screen.getByTestId(tid.openArtifactFrame) as HTMLIFrameElement).getAttribute("src"))
        .toBe("https://oa.alook.ai/a/pg_next")
    })
    expect(screen.queryByText("Unsaved changes may be lost if you close now.")).toBeNull()

    fireEvent.click(screen.getByLabelText("Close page"))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("does not refetch one-time viewer token on window focus or reconnect, and fetches a fresh ticket on reopen", async () => {
    const fetchSpy = vi.spyOn(apiClient, "apiFetch")
    fetchSpy.mockResolvedValueOnce({
      embedUrl: "https://oa.alook.ai/a/pg_launch?ticket=first",
      allowedOrigins: ["https://oa.alook.ai"],
      expiresAt: "2026-11-27T13:00:00Z",
    })
    fetchSpy.mockResolvedValueOnce({
      embedUrl: "https://oa.alook.ai/a/pg_launch?ticket=second",
      allowedOrigins: ["https://oa.alook.ai"],
      expiresAt: "2026-11-27T13:05:00Z",
    })

    const onOpenChange = vi.fn()
    const view = renderCommunity(
      <OpenArtifactSheet page={samplePage} open onOpenChange={onOpenChange} />,
    )

    const initialFrame = await waitFor(() => screen.getByTestId(tid.openArtifactFrame) as HTMLIFrameElement)
    expect(initialFrame.getAttribute("src")).toBe("https://oa.alook.ai/a/pg_launch?ticket=first")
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
    expect(initialFrame.getAttribute("src")).toBe("https://oa.alook.ai/a/pg_launch?ticket=first")

    view.rerender(<OpenArtifactSheet page={null} open={false} onOpenChange={onOpenChange} />)
    view.rerender(<OpenArtifactSheet page={samplePage} open onOpenChange={onOpenChange} />)

    const reopenedFrame = await waitFor(() => screen.getByTestId(tid.openArtifactFrame) as HTMLIFrameElement)
    expect(fetchSpy).toHaveBeenCalledTimes(2)
    expect(reopenedFrame.getAttribute("src")).toBe("https://oa.alook.ai/a/pg_launch?ticket=second")
  })

  it("forwards sourceMessageId to viewer-token and refreshes when switching source messages for the same page", async () => {
    const fetchSpy = vi.spyOn(apiClient, "apiFetch")
    fetchSpy.mockResolvedValueOnce({
      embedUrl: "https://oa.alook.ai/a/pg_launch?src=msg_a",
      allowedOrigins: ["https://oa.alook.ai"],
      expiresAt: "2026-11-27T13:00:00Z",
    })
    fetchSpy.mockResolvedValueOnce({
      embedUrl: "https://oa.alook.ai/a/pg_launch?src=msg_b",
      allowedOrigins: ["https://oa.alook.ai"],
      expiresAt: "2026-11-27T13:05:00Z",
    })

    const onOpenChange = vi.fn()
    const view = renderCommunity(
      <OpenArtifactSheet
        page={{ ...samplePage, sourceMessageId: "msg_a" }}
        open
        onOpenChange={onOpenChange}
      />,
    )

    const frameA = await waitFor(() => screen.getByTestId(tid.openArtifactFrame) as HTMLIFrameElement)
    expect(frameA.getAttribute("src")).toBe("https://oa.alook.ai/a/pg_launch?src=msg_a")
    expect(fetchSpy).toHaveBeenNthCalledWith(1, "/api/community/pages/pg_launch/viewer-token", {
      method: "POST",
      body: JSON.stringify({ sourceMessageId: "msg_a" }),
      signal: expect.any(AbortSignal),
    })

    view.rerender(
      <OpenArtifactSheet
        page={{ ...samplePage, sourceMessageId: "msg_b" }}
        open
        onOpenChange={onOpenChange}
      />,
    )

    await waitFor(() => {
      expect((screen.getByTestId(tid.openArtifactFrame) as HTMLIFrameElement).getAttribute("src"))
        .toBe("https://oa.alook.ai/a/pg_launch?src=msg_b")
    })
    expect(fetchSpy).toHaveBeenNthCalledWith(2, "/api/community/pages/pg_launch/viewer-token", {
      method: "POST",
      body: JSON.stringify({ sourceMessageId: "msg_b" }),
      signal: expect.any(AbortSignal),
    })
  })

  it("shows Share popover only for the page owner, toggles public link on/off, and never shows the public badge", async () => {
    const fetchSpy = vi.spyOn(apiClient, "apiFetch")
    fetchSpy.mockResolvedValueOnce({
      embedUrl: "https://oa.alook.ai/a/pg_launch",
      allowedOrigins: ["https://oa.alook.ai"],
      expiresAt: "2026-11-27T13:00:00Z",
      canManageShare: true,
    })
    fetchSpy.mockResolvedValueOnce({
      canManage: true,
      publicAccess: false,
      shareUrl: null,
    })
    fetchSpy.mockResolvedValueOnce({
      canManage: true,
      publicAccess: true,
      shareUrl: "https://alook.ai/p/share-token-123",
    })
    fetchSpy.mockResolvedValueOnce({
      canManage: true,
      publicAccess: false,
      shareUrl: null,
    })

    renderCommunity(
      <OpenArtifactSheet page={samplePage} open onOpenChange={vi.fn()} />,
    )

    const shareTrigger = await waitFor(() => screen.getByTestId(tid.openArtifactShareTrigger))
    expect(screen.queryByTestId(tid.publicPageBadge)).toBeNull()

    fireEvent.click(shareTrigger)
    const toggle = await waitFor(() => screen.getByTestId(tid.openArtifactShareSwitch))
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith("/api/community/pages/pg_launch/share", {
        method: "GET",
        signal: expect.any(AbortSignal),
      })
    })
    expect(screen.queryByTestId(tid.openArtifactShareUrl)).toBeNull()

    fireEvent.click(toggle)
    const linkBox = await waitFor(() => screen.getByTestId(tid.openArtifactShareUrl))
    expect(linkBox.textContent).toBe("https://alook.ai/p/share-token-123")
    expect(fetchSpy).toHaveBeenCalledWith("/api/community/pages/pg_launch/share", {
      method: "PATCH",
      body: JSON.stringify({ publicAccess: true }),
      signal: undefined,
    })

    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })
    fireEvent.click(screen.getByTestId(tid.openArtifactShareCopy))
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("https://alook.ai/p/share-token-123")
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

  it("hides Share trigger when viewer is not the page owner", async () => {
    vi.spyOn(apiClient, "apiFetch").mockResolvedValueOnce({
      embedUrl: "https://oa.alook.ai/a/pg_launch",
      allowedOrigins: ["https://oa.alook.ai"],
      expiresAt: "2026-11-27T13:00:00Z",
      canManageShare: false,
    })

    renderCommunity(
      <OpenArtifactSheet page={samplePage} open onOpenChange={vi.fn()} />,
    )

    await waitFor(() => screen.getByTestId(tid.openArtifactFrame))
    expect(screen.queryByTestId(tid.openArtifactShareTrigger)).toBeNull()
    expect(screen.queryByTestId(tid.publicPageBadge)).toBeNull()
  })

  it("keeps branded loading overlay across bootstrap onLoad until shell_ready and recovers from bootstrap_error", async () => {
    const fetchSpy = vi.spyOn(apiClient, "apiFetch")
    fetchSpy.mockResolvedValueOnce({
      embedUrl: "https://oa.alook.ai/alook/open/art_sheet#ticket=first",
      allowedOrigins: ["https://oa.alook.ai"],
      expiresAt: "2026-11-27T13:00:00Z",
    })
    fetchSpy.mockResolvedValueOnce({
      embedUrl: "https://oa.alook.ai/alook/open/art_sheet#ticket=second",
      allowedOrigins: ["https://oa.alook.ai"],
      expiresAt: "2026-11-27T13:05:00Z",
    })

    renderCommunity(
      <OpenArtifactSheet page={samplePage} open onOpenChange={vi.fn()} />,
    )

    const frame = await waitFor(() => screen.getByTestId(tid.openArtifactFrame) as HTMLIFrameElement)
    const fakeWindow = { postMessage: vi.fn() } as unknown as Window
    Object.defineProperty(frame, "contentWindow", { value: fakeWindow, configurable: true })

    fireEvent.load(frame)
    expect(screen.getByTestId(tid.publicPageLoading)).toBeTruthy()
    expect(frame.className).toContain("opacity-0")

    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: "https://oa.alook.ai",
        source: fakeWindow,
        data: { openArtifact: "bootstrap_error", message: "Could not open Page." },
      }))
    })

    const retryButton = await waitFor(() => screen.getByTestId(tid.openArtifactRetry))
    expect(screen.queryByTestId(tid.openArtifactFrame)).toBeNull()

    fireEvent.click(retryButton)
    const retriedFrame = await waitFor(() => screen.getByTestId(tid.openArtifactFrame) as HTMLIFrameElement)
    expect(retriedFrame.getAttribute("src")).toBe("https://oa.alook.ai/alook/open/art_sheet#ticket=second")
    Object.defineProperty(retriedFrame, "contentWindow", { value: fakeWindow, configurable: true })

    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: "https://oa.alook.ai",
        source: fakeWindow,
        data: { openArtifact: "shell_ready", artifact: "art_sheet" },
      }))
    })

    await waitFor(() => {
      expect(screen.queryByTestId(tid.publicPageLoading)).toBeNull()
    })
    expect(retriedFrame.className).toContain("opacity-100")
  })

  it("uses 1-hop POST form boot when openAction and openAssertion are present and sends host_hello once on shell_hello", async () => {
    const submitSpy = vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(() => {})
    vi.spyOn(apiClient, "apiFetch").mockResolvedValue({
      embedUrl: "https://oa.alook.ai/alook/open/art_direct#ticket=fallback",
      openAction: "https://oa.alook.ai/alook/open/art_direct",
      openAssertion: "payload.signature",
      contentOrigin: "https://art-direct.alook.page",
      allowedOrigins: ["https://oa.alook.ai"],
      expiresAt: "2026-11-27T13:00:00Z",
    })

    renderCommunity(
      <OpenArtifactSheet page={samplePage} open onOpenChange={vi.fn()} />,
    )

    const frame = await waitFor(() => screen.getByTestId(tid.openArtifactFrame) as HTMLIFrameElement)
    expect(frame.getAttribute("src")).toBeNull()
    expect(frame.getAttribute("name")).toMatch(/^alook-page-frame-/)
    expect(submitSpy).toHaveBeenCalledTimes(1)

    const postMessage = vi.fn()
    const fakeWindow = { postMessage } as unknown as Window
    Object.defineProperty(frame, "contentWindow", { value: fakeWindow, configurable: true })

    act(() => {
      window.dispatchEvent(new MessageEvent("message", {
        origin: "https://oa.alook.ai",
        source: fakeWindow,
        data: { openArtifact: "shell_hello", version: "1", protocol: 1, artifact: "p", id: "art_direct", title: "Deck", type: "slides" },
      }))
    })
    expect(postMessage).toHaveBeenCalledTimes(1)
  })

  it("embeds directUrl straight on the content origin without outer Shell form and reveals on load", async () => {
    const submitSpy = vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(() => {})
    vi.spyOn(apiClient, "apiFetch").mockResolvedValue({
      embedUrl: "https://oa.alook.ai/alook/open/art_direct",
      directUrl: "https://art-direct.alook.page/docs/signed-tok/index.html",
      contentOrigin: "https://art-direct.alook.page",
      allowedOrigins: ["https://oa.alook.ai", "https://art-direct.alook.page"],
      expiresAt: "2026-11-27T13:00:00Z",
    })

    renderCommunity(
      <OpenArtifactSheet page={samplePage} open onOpenChange={vi.fn()} />,
    )

    const frame = await waitFor(() => screen.getByTestId(tid.openArtifactFrame) as HTMLIFrameElement)
    expect(frame.getAttribute("src")).toBe("https://art-direct.alook.page/docs/signed-tok/index.html?theme=light")
    expect(frame.getAttribute("referrerpolicy")).toBe("strict-origin")
    expect(submitSpy).not.toHaveBeenCalled()
    expect(screen.getByTestId(tid.publicPageLoading)).toBeTruthy()

    fireEvent.load(frame)
    await waitFor(() => {
      expect(screen.queryByTestId(tid.publicPageLoading)).toBeNull()
    })
    expect(frame.className).toContain("opacity-100")
  })

  it("consumes a fresh hover-prefetched directUrl on click with 0 extra fetches and fetches fresh on reopen", async () => {
    const fetchSpy = vi.spyOn(apiClient, "apiFetch")
      .mockResolvedValueOnce({
        embedUrl: "https://oa.alook.ai/alook/open/art_static",
        directUrl: "https://art-static--opaque123456789012345678.alook.page/_f/v1/",
        staticDirect: true,
        contentVersion: "v1",
        contentOrigin: "https://art-static--opaque123456789012345678.alook.page",
        allowedOrigins: ["https://oa.alook.ai", "https://art-static--opaque123456789012345678.alook.page"],
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      })
      .mockResolvedValueOnce({
        embedUrl: "https://oa.alook.ai/alook/open/art_static",
        directUrl: "https://art-static--opaque123456789012345678.alook.page/_f/v2/",
        staticDirect: true,
        contentVersion: "v2",
        contentOrigin: "https://art-static--opaque123456789012345678.alook.page",
        allowedOrigins: ["https://oa.alook.ai", "https://art-static--opaque123456789012345678.alook.page"],
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      })

    const view = renderCommunity(
      <>
        <MessageOpenArtifactCard page={samplePage} />
        <OpenArtifactSheet page={samplePage} open={false} onOpenChange={vi.fn()} />
      </>,
    )

    fireEvent.pointerEnter(screen.getByTestId(tid.openArtifactCard(samplePage.id)))
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(1)
    })

    view.rerender(
      <>
        <MessageOpenArtifactCard page={samplePage} />
        <OpenArtifactSheet page={samplePage} open onOpenChange={vi.fn()} />
      </>,
    )

    const frame = await waitFor(() => screen.getByTestId(tid.openArtifactFrame) as HTMLIFrameElement)
    expect(frame.getAttribute("src")).toBe("https://art-static--opaque123456789012345678.alook.page/_f/v1/?theme=light")
    expect(frame.getAttribute("referrerpolicy")).toBe("strict-origin")
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    view.rerender(
      <>
        <MessageOpenArtifactCard page={samplePage} />
        <OpenArtifactSheet page={samplePage} open={false} onOpenChange={vi.fn()} />
      </>,
    )
    view.rerender(
      <>
        <MessageOpenArtifactCard page={samplePage} />
        <OpenArtifactSheet page={samplePage} open onOpenChange={vi.fn()} />
      </>,
    )

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(2)
    })
    await waitFor(() => {
      const reopened = screen.getByTestId(tid.openArtifactFrame) as HTMLIFrameElement
      expect(reopened.getAttribute("src")).toBe("https://art-static--opaque123456789012345678.alook.page/_f/v2/?theme=light")
    })
  })

  it("reuses an in-flight hover prefetch promise when clicked before completion (only 1 fetch)", async () => {
    let resolveInFlight!: (value: unknown) => void
    const pendingPromise = new Promise((resolve) => {
      resolveInFlight = resolve
    })
    const fetchSpy = vi.spyOn(apiClient, "apiFetch")
      .mockReturnValueOnce(pendingPromise as Promise<never>)
      .mockResolvedValueOnce({
        embedUrl: "https://oa.alook.ai/alook/open/art_static",
        directUrl: "https://art-static--opaque123456789012345678.alook.page/_f/v2/",
        staticDirect: true,
        contentVersion: "v2",
        contentOrigin: "https://art-static--opaque123456789012345678.alook.page",
        allowedOrigins: ["https://oa.alook.ai", "https://art-static--opaque123456789012345678.alook.page"],
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      })

    const view = renderCommunity(
      <>
        <MessageOpenArtifactCard page={samplePage} />
        <OpenArtifactSheet page={samplePage} open={false} onOpenChange={vi.fn()} />
      </>,
    )

    fireEvent.pointerEnter(screen.getByTestId(tid.openArtifactCard(samplePage.id)))
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(1)
    })

    // User clicks while prefetch is still in flight -> must NOT fire a second POST /viewer-token
    view.rerender(
      <>
        <MessageOpenArtifactCard page={samplePage} />
        <OpenArtifactSheet page={samplePage} open onOpenChange={vi.fn()} />
      </>,
    )
    await act(async () => {
      await Promise.resolve()
    })
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    act(() => {
      resolveInFlight({
        embedUrl: "https://oa.alook.ai/alook/open/art_static",
        directUrl: "https://art-static--opaque123456789012345678.alook.page/_f/v1/",
        staticDirect: true,
        contentVersion: "v1",
        contentOrigin: "https://art-static--opaque123456789012345678.alook.page",
        allowedOrigins: ["https://oa.alook.ai", "https://art-static--opaque123456789012345678.alook.page"],
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      })
    })

    const frame = await waitFor(() => screen.getByTestId(tid.openArtifactFrame) as HTMLIFrameElement)
    expect(frame.getAttribute("src")).toBe("https://art-static--opaque123456789012345678.alook.page/_f/v1/?theme=light")
    expect(frame.getAttribute("referrerpolicy")).toBe("strict-origin")
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    // Reopen must fetch fresh (in-flight prefetch was single-use)
    view.rerender(
      <>
        <MessageOpenArtifactCard page={samplePage} />
        <OpenArtifactSheet page={samplePage} open={false} onOpenChange={vi.fn()} />
      </>,
    )
    view.rerender(
      <>
        <MessageOpenArtifactCard page={samplePage} />
        <OpenArtifactSheet page={samplePage} open onOpenChange={vi.fn()} />
      </>,
    )
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(2)
    })
  })

  it("routes Page open_external and Share public link through Tauri opener instead of window.open", async () => {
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
      return {
        embedUrl: "https://oa.alook.ai/a/pg_launch?v=1",
        allowedOrigins: ["https://oa.alook.ai"],
        expiresAt: "2026-11-27T13:00:00Z",
        canManageShare: true,
      }
    })

    try {
      renderCommunity(
        <OpenArtifactSheet page={samplePage} open onOpenChange={vi.fn()} />,
      )

      const frame = await waitFor(() => screen.getByTestId(tid.openArtifactFrame) as HTMLIFrameElement)
      const fakeWindow = { postMessage: vi.fn() } as unknown as Window
      Object.defineProperty(frame, "contentWindow", { value: fakeWindow, configurable: true })

      act(() => {
        window.dispatchEvent(new MessageEvent("message", {
          origin: "https://oa.alook.ai",
          source: fakeWindow,
          data: { openArtifact: "open_external", url: "https://docs.example.com/guide" },
        }))
      })

      await waitFor(() => {
        expect(openUrl).toHaveBeenCalledWith("https://docs.example.com/guide")
      })
      expect(openWindow).not.toHaveBeenCalled()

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
})
