import type { ComponentProps } from "react"
import { describe, expect, it, vi } from "vitest"
import { render, screen, within } from "@/test/react-dom-harness"
import { LandingFooter } from "./landing-footer"
import { MARKETING_FOOTER_COLUMNS, MARKETING_FOOTER_LINKS } from "./marketing-site-links"

vi.mock("next/link", () => ({
  default: ({ href, children, prefetch: _prefetch, ...props }: ComponentProps<"a"> & { prefetch?: boolean }) => (
    <a data-next-link="true" href={typeof href === "string" ? href : String(href)} {...props}>{children}</a>
  ),
}))
vi.mock("next/image", () => ({
  default: ({ src, alt }: { src: string; alt: string }) => <img src={src} alt={alt} />,
}))
vi.mock("@/components/layout/github-outbound-link", () => ({
  GithubOutboundLink: ({ children, surface: _surface, ...props }: ComponentProps<"a"> & { surface?: string }) => (
    <a href="https://github.com/alookai/alook" {...props}>{children}</a>
  ),
}))

describe("LandingFooter", () => {
  it("renders four Title Case link columns with all marketing and campaign links in order", () => {
    const { container } = render(<LandingFooter zone="main" />)
    const nav = screen.getByRole("navigation", { name: "Footer navigation" })
    const groups = within(nav).getAllByRole("group")

    expect(groups).toHaveLength(4)
    expect(groups.map((group) => group.getAttribute("aria-labelledby"))).toEqual([
      "footer-col-product",
      "footer-col-solutions",
      "footer-col-resources",
      "footer-col-company",
    ])
    for (const column of MARKETING_FOOTER_COLUMNS) {
      const heading = container.querySelector(`#footer-col-${column.title.toLowerCase()}`)
      expect(heading?.textContent).toBe(column.title)
      expect(heading?.tagName).toBe("P")
    }

    const links = [...nav.querySelectorAll("a")]
    expect(links.map((link) => ({ href: link.getAttribute("href"), label: link.textContent }))).toEqual(
      MARKETING_FOOTER_LINKS.map(({ href, label }) => ({ href, label })),
    )

    expect(container.querySelectorAll('[aria-label="Alook social links"] a')).toHaveLength(3)
    expect(container.textContent).toContain("MEMODB PTE. LTD.")

    const brandLink = screen.getByRole("link", { name: "Alook home" })
    expect(brandLink).toHaveTextContent("Alook")
    expect(brandLink.querySelector('img[src="/alook.svg"]')).toHaveAttribute("alt", "")
  })

  it("uses document links only for cross-zone routes in both main and blog zones", () => {
    const main = render(<LandingFooter zone="main" />)
    const mainNav = main.container.querySelector("nav")!
    expect(mainNav.querySelector('a[href="/blog"]')?.getAttribute("data-next-link")).toBeNull()
    expect(mainNav.querySelector('a[href="/tutorials"]')?.getAttribute("data-next-link")).toBeNull()
    expect(mainNav.querySelector('a[href="/usecases"]')?.getAttribute("data-next-link")).toBeNull()
    expect(mainNav.querySelector('a[href="/changelog"]')?.getAttribute("data-next-link")).toBe("true")
    expect(mainNav.querySelector('a[href="/tools"]')?.getAttribute("data-next-link")).toBe("true")
    expect(mainNav.querySelector('a[href="/multiplayer-ai"]')?.getAttribute("data-next-link")).toBe("true")
    expect(mainNav.querySelector('a[href="/ai-team-chat"]')?.getAttribute("data-next-link")).toBe("true")
    expect(mainNav.querySelector('a[href="/chatgpt-group-chat"]')?.getAttribute("data-next-link")).toBe("true")
    expect(mainNav.querySelector('a[href="/claude-group-chat"]')?.getAttribute("data-next-link")).toBe("true")
    expect(mainNav.querySelector('a[href="/discord-alternative"]')?.getAttribute("data-next-link")).toBe("true")
    expect(mainNav.querySelector('a[href="/slack-alternative"]')?.getAttribute("data-next-link")).toBe("true")
    const mainStatus = mainNav.querySelector('a[href="https://status.alook.ai"]')
    expect(mainStatus?.textContent).toBe("System Status")
    expect(mainStatus?.getAttribute("data-next-link")).toBeNull()
    expect(mainStatus?.getAttribute("target")).toBe("_blank")
    expect(mainStatus?.getAttribute("rel")).toBe("noopener noreferrer")
    main.unmount()

    const blog = render(<LandingFooter zone="blog" />)
    const blogNav = blog.container.querySelector("nav")!
    expect(blogNav.querySelector('a[href="/changelog"]')).not.toBeNull()
    expect(blogNav.querySelector('a[href="/changelog"]')?.getAttribute("data-next-link")).toBeNull()
    expect(blogNav.querySelector('a[href="/tools"]')).not.toBeNull()
    expect(blogNav.querySelector('a[href="/tools"]')?.getAttribute("data-next-link")).toBeNull()
    expect(blogNav.querySelector('a[href="/blog"]')?.getAttribute("data-next-link")).toBe("true")
    expect(blogNav.querySelector('a[href="/tutorials"]')?.getAttribute("data-next-link")).toBe("true")
    expect(blogNav.querySelector('a[href="/usecases"]')?.getAttribute("data-next-link")).toBe("true")
    expect(blogNav.querySelector('a[href="/multiplayer-ai"]')?.getAttribute("data-next-link")).toBeNull()
    expect(blogNav.querySelector('a[href="/ai-team-chat"]')?.getAttribute("data-next-link")).toBeNull()
    expect(blogNav.querySelector('a[href="/chatgpt-group-chat"]')?.getAttribute("data-next-link")).toBeNull()
    expect(blogNav.querySelector('a[href="/claude-group-chat"]')?.getAttribute("data-next-link")).toBeNull()
    expect(blogNav.querySelector('a[href="/discord-alternative"]')?.getAttribute("data-next-link")).toBeNull()
    expect(blogNav.querySelector('a[href="/slack-alternative"]')?.getAttribute("data-next-link")).toBeNull()
    const blogStatus = blogNav.querySelector('a[href="https://status.alook.ai"]')
    expect(blogStatus?.textContent).toBe("System Status")
    expect(blogStatus?.getAttribute("data-next-link")).toBeNull()
    expect(blogStatus?.getAttribute("target")).toBe("_blank")
    expect(blogStatus?.getAttribute("rel")).toBe("noopener noreferrer")
  })
})
