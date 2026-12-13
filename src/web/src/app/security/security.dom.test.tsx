import { describe, expect, it, vi } from "vitest"
import { render, screen } from "@/test/react-dom-harness"
import SecurityPage from "./page"

vi.mock("./security.module.css", () => ({
  default: new Proxy({}, { get: (_target, key) => String(key) }),
}))

describe("SecurityPage", () => {
  it("documents local execution boundary, local PII filters, access controls, and self-hosting", () => {
    const { container } = render(<SecurityPage />)
    const heading = screen.getByRole("heading", { level: 1 })
    expect(heading).toHaveTextContent("Your files stay on your machine")
    expect(heading.textContent?.trim()).not.toMatch(/\.$/)
    expect(heading.querySelector('[data-slot="hand-accent"]')?.textContent).toBe("machine")
    const sublineWords = (container.querySelector("header p:nth-of-type(2)")?.textContent ?? "").trim().split(/\s+/).filter(Boolean)
    expect(sublineWords.length).toBeLessThanOrEqual(20)
    expect(screen.getByText(/Nothing syncs from your disk automatically/)).toBeInTheDocument()
    expect(screen.getByText(/Local connector scrubs secrets/)).toBeInTheDocument()
    expect(screen.getByText(/24\/7 later/i)).toBeInTheDocument()
    expect(screen.getByText(/Raw passwords and keys never leave your computer/)).toBeInTheDocument()
    expect(screen.getAllByText("npx @alook/app onboard").length).toBeGreaterThanOrEqual(1)
    expect(screen.getByRole("link", { name: /Inspect source on GitHub/ })).toHaveAttribute(
      "href",
      "https://github.com/alookai/alook",
    )
    expect(screen.getByText(/Do non-technical teammates or clients need to install anything/i)).toBeInTheDocument()
    expect(screen.getByText(/What happens if I close my laptop/i)).toBeInTheDocument()
  })
})
