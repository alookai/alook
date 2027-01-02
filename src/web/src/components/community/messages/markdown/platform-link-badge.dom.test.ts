import React from "react"
import { describe, expect, it } from "vitest"
import { render, screen, waitFor } from "@/test/react-dom-harness"
import { AlookLogoMark } from "../../../brand/alook-logo-mark"
import { PlatformLinkBadge } from "./platform-link-badge"

describe("PlatformLinkBadge", () => {
  it("uses the character-only AlookLogoMark inline SVG for first-party links without img elements", () => {
    render(React.createElement(
      PlatformLinkBadge,
      { href: "https://alook.ai/c/invite/abcdef" },
      "https://alook.ai/c/invite/abcdef",
    ))

    const link = screen.getByRole("link", { name: "Alook: https://alook.ai/c/invite/abcdef" })
    expect(link).toHaveAttribute("data-platform-link", "alook")
    expect(link).toHaveAttribute("data-message-external-link", "true")
    expect(link.querySelector("img")).toBeNull()

    const icon = link.querySelector("svg[data-alook-mark='true']")!
    expect(icon).toBeInTheDocument()
    expect(icon).toHaveAttribute("viewBox", "54 48 1102 1102")
    expect(icon).toHaveAttribute("aria-hidden", "true")
    expect(icon).toHaveClass("platform-link-badge-icon")
    expect(icon.querySelector("clipPath")).toBeNull()
    expect(icon.querySelector("defs")).toBeNull()

    const fills = Array.from(icon.querySelectorAll("path")).map((path) => path.getAttribute("fill"))
    expect(fills).toEqual(["#FF9915", "white", "black", "white", "black", "black"])
  })

  it("renders the full multi-color rounded-square AlookLogoMark with distinct clipPath IDs by default", () => {
    const { container } = render(React.createElement(
      React.Fragment,
      null,
      React.createElement(AlookLogoMark, { className: "size-6" }),
      React.createElement(AlookLogoMark, { className: "size-6" }),
    ))

    const [icon, secondIcon] = Array.from(container.querySelectorAll("svg[data-alook-mark='true']"))
    expect(icon).toHaveAttribute("viewBox", "0 0 1024 1024")
    expect(icon).toHaveAttribute("aria-hidden", "true")

    const fills = Array.from(icon.querySelectorAll("path")).map((path) => path.getAttribute("fill"))
    expect(fills).toEqual(expect.arrayContaining(["#FE4365", "#8A5A9E", "#45ADA8", "#6A8CAF", "#FF9915", "white", "black"]))

    const clipPath = icon.querySelector("clipPath")!
    const secondClipPath = secondIcon.querySelector("clipPath")!
    expect(clipPath.querySelector("rect")).toHaveAttribute("rx", "236")
    expect(clipPath.id).toBeTruthy()
    expect(secondClipPath.id).toBeTruthy()
    expect(clipPath.id).not.toBe(secondClipPath.id)
    expect(icon.querySelector(`g[clip-path="url(#${clipPath.id})"]`)).toBeInTheDocument()
  })

  it("adds a platform icon and accessible label to a supported URL", () => {
    render(React.createElement(
      PlatformLinkBadge,
      { href: "https://github.com/alookai/alook/pull/598", target: "_blank" },
      "https://github.com/alookai/alook/pull/598",
    ))

    const link = screen.getByRole("link", { name: "GitHub: https://github.com/alookai/alook/pull/598" })
    expect(link).toHaveAttribute("data-platform-link", "github")
    expect(link).toHaveAttribute("data-message-external-link", "true")
    expect(link).toHaveAttribute("target", "_blank")
    expect(link.querySelectorAll("svg")).toHaveLength(1)
    expect(link.querySelector("span")).toHaveTextContent("https://github.com/alookai/alook/pull/598")
  })

  it("renders the WeChat platform icon and accessible label for WeChat Official Account links", () => {
    const view = render(React.createElement(
      PlatformLinkBadge,
      { href: "https://mp.weixin.qq.com/s/sample-article", target: "_blank" },
      "https://mp.weixin.qq.com/s/sample-article",
    ))

    const link = screen.getByRole("link", { name: "WeChat: https://mp.weixin.qq.com/s/sample-article" })
    expect(link).toHaveAttribute("data-platform-link", "wechat")
    expect(link).toHaveAttribute("data-message-external-link", "true")
    expect(link).toHaveAttribute("target", "_blank")
    const icon = link.querySelector("svg.platform-link-badge-icon")
    expect(icon).toBeInTheDocument()
    expect(icon).toHaveAttribute("aria-hidden", "true")
    expect(link.querySelectorAll("svg")).toHaveLength(1)
    expect(link.querySelector("span")).toHaveTextContent("https://mp.weixin.qq.com/s/sample-article")

    view.rerender(React.createElement(
      PlatformLinkBadge,
      { href: "https://wechat.com/en/" },
      "WeChat Article",
    ))
    const titled = screen.getByRole("link", { name: "WeChat Article — WeChat: https://wechat.com/en/" })
    expect(titled).toHaveAttribute("data-platform-link", "wechat")
    expect(titled.querySelectorAll("svg.platform-link-badge-icon")).toHaveLength(1)
  })

  it("uses a local-machine icon for localhost links", () => {
    render(React.createElement(
      PlatformLinkBadge,
      { href: "http://localhost:3000/c/me" },
      "http://localhost:3000/c/me",
    ))

    const link = screen.getByRole("link", { name: "Local: http://localhost:3000/c/me" })
    expect(link).toHaveAttribute("data-platform-link", "local")
    expect(link.querySelectorAll("svg")).toHaveLength(1)
  })

  it("reuses the product's official OpenAI mark", () => {
    render(React.createElement(
      PlatformLinkBadge,
      { href: "https://platform.openai.com/docs" },
      "https://platform.openai.com/docs",
    ))

    const link = screen.getByRole("link", { name: "OpenAI: https://platform.openai.com/docs" })
    expect(link).toHaveAttribute("data-platform-link", "openai")
    expect(link.querySelector('[data-provider-logo="openai"]')).toBeInTheDocument()
  })

  it("gives an unsupported URL the generic link icon and the same badge treatment", () => {
    render(React.createElement(
      PlatformLinkBadge,
      { href: "https://example.com/story", className: "existing-link" },
      "Example story",
    ))

    const link = screen.getByRole("link", { name: "Example story — Link: https://example.com/story" })
    expect(link).toHaveClass("platform-link-badge", "existing-link")
    expect(link).toHaveAttribute("data-platform-link", "generic")
    expect(link).toHaveAttribute("data-message-external-link", "true")
    expect(link.querySelectorAll("svg")).toHaveLength(1)
    expect(link.querySelector("span")).toHaveTextContent("Example story")
  })

  it.each([
    "/c/preview/channels/c1/attachments/att_1?preview=html",
    "//alook.ai/c/preview/channels/c1/attachments/att_1?preview=html",
    "https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=html",
    "/sign-in?redirect=%2Fc%2Fpreview%2Fchannels%2Fc1",
    "/p/share-token",
    "/api/community/channels/c1/attachments/att_1?preview=html",
  ])("neutralizes blocked preview or non-community relative link %s without rendering an anchor", (href) => {
    const { container, unmount } = render(React.createElement(
      PlatformLinkBadge,
      { href },
      "Click here",
    ))

    expect(container.querySelector("a")).toBeNull()
    const blocked = container.querySelector('[data-message-blocked-link="true"]')
    expect(blocked).not.toBeNull()
    expect(blocked).toHaveTextContent("Click here")
    unmount()
  })

  it("lazy-loads external brand SVG icons with 1 stable .platform-link-badge-icon slot throughout", async () => {
    const view = render(React.createElement(
      PlatformLinkBadge,
      { href: "https://github.com/alookai/alook/pull/595", target: "_blank" },
      "PR #595",
    ))

    const link = screen.getByRole("link", { name: "PR #595 — GitHub: https://github.com/alookai/alook/pull/595" })
    expect(link.querySelectorAll("svg.platform-link-badge-icon")).toHaveLength(1)

    await waitFor(() => {
      const svg = link.querySelector("svg.platform-link-badge-icon")
      expect(svg).not.toBeNull()
      // Simple Icons GitHub mark renders a single <path> with viewBox 0 0 24 24 and no Lucide class
      expect(svg?.getAttribute("class")).not.toContain("lucide")
    })
    expect(link.querySelectorAll("svg")).toHaveLength(1)
    view.unmount()
  })
})
