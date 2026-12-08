import { beforeEach, describe, expect, it, vi } from "vitest"
import { render, screen } from "@/test/react-dom-harness"

const mocks = vi.hoisted(() => ({
  tauri: false,
  pathname: "/" as string | null,
}))

vi.mock("@alook/shared/mode", () => ({
  isTauri: () => mocks.tauri,
}))

vi.mock("next/navigation", () => ({
  usePathname: () => mocks.pathname,
}))

vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: React.ComponentProps<"a">) => (
    <a data-next-link="true" href={href} {...props}>{children}</a>
  ),
}))

vi.mock("@/components/brand/typewriter-visual", () => ({
  TypewriterVisual: ({ paper }: { paper: React.ReactNode }) => <div>{paper}</div>,
}))

import { ErrorContent } from "./error-content"
import { NotFoundContent } from "./not-found-content"
import CommunityError from "@/app/c/error"
import CommunityNotFound from "@/app/c/not-found"

describe("ErrorContent and NotFoundContent home target", () => {
  beforeEach(() => {
    mocks.tauri = false
    mocks.pathname = "/"
  })

  it("routes /c error and not-found boundaries to /c/me", () => {
    const errorView = render(<CommunityError error={new Error("boom")} reset={() => {}} />)
    expect(screen.getByRole("link", { name: "Go home" })).toHaveAttribute("href", "/c/me")
    errorView.unmount()

    render(<CommunityNotFound />)
    expect(screen.getByRole("link", { name: "Go home" })).toHaveAttribute("href", "/c/me")
  })

  it("routes root ErrorContent and NotFoundContent to /c/me inside isTauri()", () => {
    mocks.tauri = true
    mocks.pathname = "/pricing"

    const errorView = render(<ErrorContent reset={() => {}} />)
    expect(screen.getByRole("link", { name: "Go home" })).toHaveAttribute("href", "/c/me")
    errorView.unmount()

    render(<NotFoundContent />)
    expect(screen.getByRole("link", { name: "Go home" })).toHaveAttribute("href", "/c/me")
  })

  it("routes root ErrorContent and NotFoundContent to /c/me on /c paths in a regular browser", () => {
    mocks.tauri = false
    mocks.pathname = "/c/channels/missing"

    const errorView = render(<ErrorContent reset={() => {}} />)
    expect(screen.getByRole("link", { name: "Go home" })).toHaveAttribute("href", "/c/me")
    errorView.unmount()

    render(<NotFoundContent />)
    expect(screen.getByRole("link", { name: "Go home" })).toHaveAttribute("href", "/c/me")
  })

  it("keeps public browser ErrorContent and NotFoundContent pointing to /", () => {
    mocks.tauri = false
    mocks.pathname = "/pricing"

    const errorView = render(<ErrorContent reset={() => {}} />)
    expect(screen.getByRole("link", { name: "Go home" })).toHaveAttribute("href", "/")
    errorView.unmount()

    render(<NotFoundContent />)
    expect(screen.getByRole("link", { name: "Go home" })).toHaveAttribute("href", "/")
  })
})
