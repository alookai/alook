import React from "react"
import { hydrateRoot } from "react-dom/client"
import { renderToString } from "react-dom/server"
import { act, render } from "@/test/react-dom-harness"
import { describe, expect, it, vi } from "vitest"
import { BRAND_COPYRIGHT_YEAR } from "@/lib/brand-copy"

vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: React.ComponentProps<"a">) => (
    <a data-next-link="true" href={href} {...props}>{children}</a>
  ),
}))
vi.mock("next/image", () => ({
  default: ({ src, alt }: { src: string; alt: string }) => <img src={src} alt={alt} />,
}))

import { isCrossZoneNavigation, PublicLayout, ZoneLink } from "./public-layout"

describe("PublicLayout zone navigation", () => {
  it.each(["/c", "/tutorials"])("forwards control and accessibility attributes for %s", (href) => {
    const { getByRole } = render(<ZoneLink href={href} zone="blog" data-variant="default" data-size="lg" aria-label="Open destination">Open</ZoneLink>)
    const link = getByRole("link", { name: "Open destination" })
    expect(link).toHaveAttribute("href", href)
    expect(link).toHaveAttribute("data-variant", "default")
    expect(link).toHaveAttribute("data-size", "lg")
    expect(link.hasAttribute("data-next-link")).toBe(href === "/tutorials")
  })

  it("classifies only document transitions across Worker ownership", () => {
    expect(isCrossZoneNavigation("/guides#coding-agents", "main")).toBe(true)
    expect(isCrossZoneNavigation("/guides/", "blog")).toBe(false)
    expect(isCrossZoneNavigation("/tutorials", "main")).toBe(true)
    expect(isCrossZoneNavigation("/tutorials/codex-and-claude-code", "blog")).toBe(false)
    expect(isCrossZoneNavigation("/guides-other", "main")).toBe(true)
    expect(isCrossZoneNavigation("/blog", "main")).toBe(true)
    expect(isCrossZoneNavigation("/blogger", "main")).toBe(true)
    expect(isCrossZoneNavigation("/pricing", "main")).toBe(false)
    expect(isCrossZoneNavigation("/", "blog")).toBe(true)
    expect(isCrossZoneNavigation("/llms.txt", "blog")).toBe(true)
    expect(isCrossZoneNavigation("/blog/topic/agents", "blog")).toBe(false)
    expect(isCrossZoneNavigation("https://github.com/alookai/alook", "blog")).toBe(false)
  })

  it("uses hard anchors for Blog-to-main and Next links within Blog", () => {
    const { container } = render(
      <PublicLayout zone="blog" breadcrumb="Blog" footer="rich">
        content
      </PublicLayout>,
    )

    expect(container.innerHTML).toContain('<a href="/" class="flex items-center gap-1">')
    expect(container.innerHTML).toContain('data-next-link="true" href="/blog"')
    expect(container.innerHTML).toContain('data-next-link="true" href="/usecases"')
    expect(container.innerHTML).toContain('<a href="/llms.txt"')
  })

  it("uses hard anchors for main-to-Blog and Next links within main", () => {
    const { container } = render(
      <PublicLayout zone="main" footer="rich">content</PublicLayout>,
    )

    expect(container.innerHTML).toContain('data-next-link="true" href="/"')
    expect(container.innerHTML).toContain('<a href="/blog"')
    expect(container.innerHTML).toContain('<a href="/usecases"')
    expect(container.innerHTML).toContain('data-next-link="true" href="/privacy"')
    expect(container.innerHTML).toContain('data-next-link="true" href="/dpa"')
    const footer = container.querySelector("footer")
    expect(footer).not.toBeNull()
    expect(footer!.className).not.toContain("border-t")
    expect(footer!.textContent).toContain("Privacy Policy")
    expect(footer!.textContent).toContain("Terms of Service")
  })

  it("renders simple footer without a top divider border", () => {
    const { container } = render(
      <PublicLayout zone="main" footer="simple">content</PublicLayout>,
    )
    const footer = container.querySelector("footer")
    expect(footer).not.toBeNull()
    expect(footer!.className).not.toContain("border-t")
  })

  it.each(["simple", "rich"] as const)(
    "hydrates %s footer with deterministic copyright year across year boundaries",
    async (footerVariant) => {
      const expectedCopyright = `© ${BRAND_COPYRIGHT_YEAR} MEMODB PTE. LTD.`
      const onRecoverableError = vi.fn()
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
      const container = document.createElement("div")
      document.body.appendChild(container)
      let root: ReturnType<typeof hydrateRoot> | null = null

      try {
        vi.useFakeTimers({ toFake: ["Date"] })
        vi.setSystemTime(new Date("2026-12-30T12:00:00.000Z"))
        expect(new Date().getFullYear()).toBe(2026)
        const ssrHtml = renderToString(
          <PublicLayout zone="main" footer={footerVariant}>content</PublicLayout>,
        )
        expect(ssrHtml).toContain(expectedCopyright)
        container.innerHTML = ssrHtml

        vi.setSystemTime(new Date("2027-01-02T12:00:00.000Z"))
        expect(new Date().getFullYear()).toBe(2027)
        await act(async () => {
          root = hydrateRoot(
            container,
            <PublicLayout zone="main" footer={footerVariant}>content</PublicLayout>,
            { onRecoverableError },
          )
        })

        expect(onRecoverableError).not.toHaveBeenCalled()
        expect(consoleErrorSpy).not.toHaveBeenCalled()
        expect(container.textContent).toContain(expectedCopyright)
      } finally {
        if (root) {
          await act(async () => {
            root?.unmount()
          })
        }
        container.remove()
        vi.useRealTimers()
        consoleErrorSpy.mockRestore()
      }
    },
  )
})
