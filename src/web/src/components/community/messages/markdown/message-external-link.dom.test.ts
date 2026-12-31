import React from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import { toast } from "sonner"
import { DesktopPaneContext, type DesktopPaneContent } from "@/contexts/community/desktop-pane-context"
import {
  formatLocalPreviewLabel,
  parseLocalPreviewUrl,
} from "@/lib/community/media/local-preview-url"
import { MessageBlockActionsContext } from "./message-block-action-bar"
import {
  copyMessageExternalLink,
  getMessageExternalLinkCopyError,
  getMessageExternalLinkCopySuccess,
  MESSAGE_EXTERNAL_LINK_ERROR,
  MessageExternalLink,
  handleMessageExternalLinkClick,
  messageExternalLinkTargetFromEventTarget,
  openMessageExternalLink,
  tryOpenLocalPreviewLink,
} from "./message-external-link"

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
}))

afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  delete (window as Window & { __TAURI__?: unknown }).__TAURI__
})

function clickEvent(defaultPrevented = false) {
  return {
    defaultPrevented,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  }
}

describe("handleMessageExternalLinkClick", () => {
  it.each([
    "http://example.com:8080/path/to/story?source=chat#section",
    "https://github.com/alookai/alook/pull/598?view=files#diff",
    "https://alook.ai/blog/native-links?from=message#intro",
    "https://alook.ai/c/invite/abcdef?from=dm",
    "mailto:friend@example.com?subject=Hello",
    "tel:+1-555-123-4567",
  ])("opens an allowed Tauri external URL exactly once without WebView navigation: %s", async (href) => {
    const event = clickEvent()
    const order: string[] = []
    event.preventDefault.mockImplementation(() => { order.push("prevent") })
    const openUrl = vi.fn(async () => { order.push("open") })
    const onError = vi.fn()

    const opening = handleMessageExternalLinkClick(event, href, {
      tauri: true,
      openUrl,
      onError,
    })

    expect(event.preventDefault).toHaveBeenCalledOnce()
    expect(event.stopPropagation).toHaveBeenCalledOnce()
    expect(openUrl).toHaveBeenCalledOnce()
    expect(openUrl).toHaveBeenCalledWith(href)
    expect(order).toEqual(["prevent", "open"])
    await opening
    expect(onError).not.toHaveBeenCalled()
  })

  it.each([
    ["ordinary Web", false, "https://example.com"],
    ["relative App route", true, "/c/channels/server/channel"],
    ["empty mailto", true, "mailto:"],
    ["non-numeric tel", true, "tel:abc"],
    ["control char in mailto", true, "mailto:friend@example.com\r\nbcc:bad@example.com"],
    ["javascript scheme", true, "javascript:alert(1)"],
    ["file scheme", true, "file:///tmp/private"],
    ["invalid URL", true, "not a URL"],
  ])("leaves %s to its existing browser or App behavior", (_case, tauri, href) => {
    const event = clickEvent()
    const openUrl = vi.fn()

    expect(handleMessageExternalLinkClick(event, href, { tauri, openUrl })).toBeNull()

    expect(event.preventDefault).not.toHaveBeenCalled()
    expect(event.stopPropagation).not.toHaveBeenCalled()
    expect(openUrl).not.toHaveBeenCalled()
  })

  it("respects a caller that already prevented the click", () => {
    const event = clickEvent(true)
    const openUrl = vi.fn()

    expect(handleMessageExternalLinkClick(event, "https://example.com", {
      tauri: true,
      openUrl,
    })).toBeNull()

    expect(openUrl).not.toHaveBeenCalled()
  })

  it("fails closed with one visible error when an old bundle has no opener API", async () => {
    vi.mocked(toast.error).mockReset()
    const event = clickEvent()

    await handleMessageExternalLinkClick(event, "https://example.com", {
      tauri: true,
      openUrl: null,
    })

    expect(event.preventDefault).toHaveBeenCalledOnce()
    expect(toast.error).toHaveBeenCalledOnce()
    expect(toast.error).toHaveBeenCalledWith(MESSAGE_EXTERNAL_LINK_ERROR)
  })

  it.each([
    ["asynchronously", () => Promise.reject(new Error("denied"))],
    ["synchronously", () => { throw new Error("missing command") }],
  ])("fails closed with one visible error when opener rejects %s", async (_case, implementation) => {
    const event = clickEvent()
    const openUrl = vi.fn(implementation)
    const onError = vi.fn()

    await handleMessageExternalLinkClick(event, "https://example.com", {
      tauri: true,
      openUrl,
      onError,
    })

    expect(openUrl).toHaveBeenCalledOnce()
    expect(onError).toHaveBeenCalledOnce()
  })
})

describe("messageExternalLinkTargetFromEventTarget", () => {
  it("resolves the exact second marked anchor with its complete live href", () => {
    const first = {
      href: "https://example.com/first",
      getAttribute: () => "https://example.com/first",
    }
    const second = {
      href: "https://example.com/second/path?from=message&mode=full#details",
      getAttribute: () => "https://example.com/second/path?from=message&mode=full#details",
    }
    const target = {
      closest: vi.fn((selector: string) => {
        expect(selector).toBe("a[data-message-external-link]")
        return second
      }),
    }

    expect(messageExternalLinkTargetFromEventTarget(target as unknown as EventTarget)).toEqual({
      href: second.href,
    })
    expect(messageExternalLinkTargetFromEventTarget({
      closest: () => first,
    } as unknown as EventTarget)).toEqual({ href: first.href })
  })

  it.each([
    "mailto:friend@example.com",
    "tel:+15551234567",
  ])("resolves validated %s external targets", (href) => {
    expect(messageExternalLinkTargetFromEventTarget({
      closest: () => ({ href, getAttribute: () => href }),
    } as unknown as EventTarget)).toEqual({ href })
  })

  it.each([
    ["non-link", { closest: () => null }],
    ["browser-normalized relative app route", {
      closest: () => ({
        href: "http://localhost:3000/c/me",
        getAttribute: () => "/c/me",
      }),
    }],
    ["file scheme", {
      closest: () => ({
        href: "file:///tmp/private",
        getAttribute: () => "file:///tmp/private",
      }),
    }],
    ["invalid", {
      closest: () => ({ href: "not a url", getAttribute: () => "not a url" }),
    }],
  ])("rejects a %s target", (_case, target) => {
    expect(messageExternalLinkTargetFromEventTarget(target as unknown as EventTarget)).toBeNull()
  })
})

describe("message external-link menu actions", () => {
  const target = { href: "https://example.com/story?from=message#section" }

  it("copies the exact href and reports visible success", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)

    await expect(copyMessageExternalLink(target, { writeText })).resolves.toBe(true)

    expect(writeText).toHaveBeenCalledOnce()
    expect(writeText).toHaveBeenCalledWith(target.href)
    expect(toast).toHaveBeenCalledWith(getMessageExternalLinkCopySuccess())
    expect(toast.error).not.toHaveBeenCalled()
  })

  it.each([
    ["missing", null],
    ["rejected", vi.fn().mockRejectedValue(new Error("denied"))],
  ])("reports visible copy failure when clipboard access is %s", async (_case, writeText) => {
    await expect(copyMessageExternalLink(target, { writeText })).resolves.toBe(false)

    expect(toast.error).toHaveBeenCalledOnce()
    expect(toast.error).toHaveBeenCalledWith(getMessageExternalLinkCopyError())
  })

  it.each([
    ["a Window proxy", {} as Window],
    ["the normal null result from an isolated opener", null],
  ])("opens browser Web exactly once with opener isolation when it returns %s", async (_case, result) => {
    const openWindow = vi.fn(() => result)

    await openMessageExternalLink(target, { tauri: false, openWindow })

    expect(openWindow).toHaveBeenCalledOnce()
    expect(openWindow).toHaveBeenCalledWith(
      target.href,
      "_blank",
      "noopener,noreferrer",
    )
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("uses the #53 Tauri system-browser opener exactly once", async () => {
    const openUrl = vi.fn().mockResolvedValue(undefined)
    const openWindow = vi.fn()

    await openMessageExternalLink(target, { tauri: true, openUrl, openWindow })

    expect(openUrl).toHaveBeenCalledOnce()
    expect(openUrl).toHaveBeenCalledWith(target.href)
    expect(openWindow).not.toHaveBeenCalled()
  })

  it.each([
    ["missing browser API", { tauri: false, openWindow: null }],
    ["throwing browser API", { tauri: false, openWindow: () => { throw new Error("blocked") } }],
    ["missing Tauri API", { tauri: true, openUrl: null }],
    ["rejected Tauri API", { tauri: true, openUrl: vi.fn().mockRejectedValue(new Error("denied")) }],
  ])("reports visible open failure for %s", async (_case, options) => {
    await openMessageExternalLink(target, options)

    expect(toast.error).toHaveBeenCalledOnce()
    expect(toast.error).toHaveBeenCalledWith(MESSAGE_EXTERNAL_LINK_ERROR)
  })
})

describe("MessageExternalLink", () => {
  it("preserves anchor attributes and marks the shared external-link surface", () => {
    render(React.createElement(MessageExternalLink, {
      href: "https://example.com/story",
      target: "_blank",
      rel: "noopener noreferrer",
    }, "Example"))

    const link = screen.getByRole("link", { name: "Example" })
    expect(link).toHaveAttribute("href", "https://example.com/story")
    expect(link).toHaveAttribute("target", "_blank")
    expect(link).toHaveAttribute("rel", "noopener noreferrer")
    expect(link).toHaveAttribute("data-message-external-link", "true")
  })

  it("uses the registered global Tauri opener from the rendered anchor", async () => {
    const openUrl = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(window, "__TAURI__", {
      configurable: true,
      value: { opener: { openUrl } },
    })
    render(React.createElement(MessageExternalLink, {
      href: "https://example.com/native",
    }, "Example"))

    fireEvent.click(screen.getByRole("link", { name: "Example" }))
    await Promise.resolve()

    expect(openUrl).toHaveBeenCalledOnce()
    expect(openUrl).toHaveBeenCalledWith("https://example.com/native")
  })

  it.each([
    "/c/preview/channels/c1/attachments/att_1?preview=html",
    "/c/./preview/channels/c1/attachments/att_1?preview=html",
    "/c/foo/../preview/channels/c1/attachments/att_1?preview=html",
    "/c/%70review/channels/c1/attachments/att_1?preview=html",
    "/c/foo%3f/%2e%2e/preview/channels/c1/attachments/att_1?preview=html",
    "/sign-in?redirect=%2Fc%2Fpreview%2Fchannels%2Fc1%2Fattachments%2Fatt_1%3Fpreview%3Dhtml",
    "/auth/native/start?attempt=1",
    "/p/share-token",
    "/api/community/channels/c1/attachments/att_1?preview=html",
    "./preview",
    "../preview",
    "//alook.ai/c/preview/channels/c1/attachments/att_1?preview=html",
    "https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=html",
    "https://alook.ai/c/foo%3f/%2e%2e/preview/channels/c1/attachments/att_1?preview=html",
    "https://alook.ai/api/community/channels/c1/attachments/att_1?preview=html",
  ])("blocks navigation and renders non-navigable markup for unsafe link %s on Web and Tauri", (href) => {
    for (const tauri of [false, true]) {
      const event = clickEvent()
      const openUrl = vi.fn()
      expect(handleMessageExternalLinkClick(event, href, { tauri, openUrl })).toBeNull()
      expect(event.preventDefault).toHaveBeenCalledOnce()
      expect(event.stopPropagation).toHaveBeenCalledOnce()
      expect(openUrl).not.toHaveBeenCalled()
    }

    const { container, unmount } = render(React.createElement(MessageExternalLink, {
      href,
    }, "Blocked link"))

    expect(container.querySelector("a")).toBeNull()
    const blocked = container.querySelector('[data-message-blocked-link="true"]')
    expect(blocked).not.toBeNull()
    expect(blocked).toHaveTextContent("Blocked link")
    unmount()
  })

  it.each([
    "/c/channels/server/channel",
    "/c/invite/abcdef",
  ])("preserves safe relative community link %s", (href) => {
    const { unmount } = render(React.createElement(MessageExternalLink, {
      href,
    }, "Community link"))

    const link = screen.getByRole("link", { name: "Community link" })
    expect(link).toHaveAttribute("href", href)
    unmount()
  })
})

describe("parseLocalPreviewUrl and desktop localhost link routing", () => {
  it.each([
    ["http://localhost:3000", "http://localhost:3000/", "localhost:3000"],
    ["http://localhost:3000/dash?tab=1#top", "http://localhost:3000/dash?tab=1#top", "localhost:3000/dash?tab=1#top"],
    ["http://127.0.0.1:8080/api", "http://127.0.0.1:8080/api", "127.0.0.1:8080/api"],
    ["http://localhost:80/app", "http://localhost:80/app", "localhost:80/app"],
  ])("accepts explicit-port loopback URL %s (including P1-4 :80)", (raw, normalized, label) => {
    const parsed = parseLocalPreviewUrl(raw)
    expect(parsed).toBe(normalized)
    expect(formatLocalPreviewLabel(parsed!)).toBe(label)
  })
  it.each([
    "http://localhost", "http://127.0.0.1/app", "https://localhost:3000", "http://user:pw@localhost:3000",
    "http://localhost:0/app", "http://localhost:70000/app", "http://sub.localhost:3000/app",
    "http://example.com:3000/app", "http://localhost:3000/a\nb", "javascript:alert(1)",
  ])("rejects non-previewable URL %s", (href) => { expect(parseLocalPreviewUrl(href)).toBeNull() })

  it("routes localhost links to DesktopPaneContext on Desktop Tauri only", async () => {
    const openPane = vi.fn<(content: DesktopPaneContent) => void>()
    const desktopEvt = clickEvent()
    expect(tryOpenLocalPreviewLink(desktopEvt, "http://localhost:5173/app", {
      openPane, sourceMessageId: "m1", sourceChannelId: "c1", tauri: true, desktop: true,
    })).toBe(true)
    expect(desktopEvt.preventDefault).toHaveBeenCalledOnce()
    expect(openPane).toHaveBeenCalledWith(expect.objectContaining({
      key: "page:local:http://localhost:5173/app", title: "localhost:5173/app", icon: "html",
    }))
    for (const [href, opts] of [
      ["http://localhost:5173/app", { openPane, tauri: false, desktop: false }],
      ["http://localhost:5173/app", { openPane, tauri: true, desktop: false }],
      ["http://localhost:5173/app", { openPane: null, tauri: true, desktop: true }],
      ["https://example.com", { openPane, tauri: true, desktop: true }],
    ] as const) expect(tryOpenLocalPreviewLink(clickEvent(), href, opts)).toBe(false)

    const openUrl = vi.fn(async () => {})
    Object.defineProperty(window, "__TAURI__", { configurable: true, writable: true, value: { opener: { openUrl } } })
    openPane.mockClear()
    render(React.createElement(DesktopPaneContext, { value: openPane },
      React.createElement("div", { "data-channel-id": "ch_dev" },
        React.createElement(MessageBlockActionsContext, { value: { enabled: true, messageId: "msg_dev" } },
          React.createElement(MessageExternalLink, { href: "http://127.0.0.1:4173/preview" }, "Local App"),
        ),
      ),
    ))
    fireEvent.click(screen.getByRole("link", { name: "Local App" }))
    expect(openPane).toHaveBeenCalledWith(
      expect.objectContaining({ key: "page:local:http://127.0.0.1:4173/preview", title: "127.0.0.1:4173/preview" }),
    )
    expect(openUrl).not.toHaveBeenCalled()

    const paneBody = openPane.mock.calls[0]?.[0]?.body
    expect(typeof paneBody).toBe("function")
    const onClose = vi.fn()
    const paneView = render(
      React.createElement(React.Suspense, { fallback: null },
        typeof paneBody === "function" ? paneBody(onClose) : null,
      ),
    )
    expect(await screen.findByText("Preview 127.0.0.1:4173 in Alook?", {}, { timeout: 5000 })).toBeInTheDocument()
    paneView.unmount()
  })
})
