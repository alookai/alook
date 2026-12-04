import React from "react"
import { describe, expect, it } from "vitest"
import { render, screen } from "@/test/react-dom-harness"
import { PlatformLinkBadge } from "./platform-link-badge"

describe("PlatformLinkBadge", () => {
  it("uses an inline Alook SVG mark for first-party links without img elements", () => {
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
    expect(icon).toHaveAttribute("aria-hidden", "true")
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
})
