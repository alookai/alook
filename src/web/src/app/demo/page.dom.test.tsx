import { createElement } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { render } from "@/test/react-dom-harness"

const mocks = vi.hoisted(() => ({
  searchParams: new URLSearchParams(),
  lastShellProps: null as Record<string, unknown> | null,
}))

vi.mock("next/navigation", () => ({
  useSearchParams: () => mocks.searchParams,
}))
vi.mock("@/components/home/landing-interactive-shell", () => ({
  default: (props: Record<string, unknown>) => {
    mocks.lastShellProps = props
    return createElement("div", { "data-testid": "demo-shell" })
  },
}))

import DemoPage from "./page"

describe("static /demo page with client searchParams", () => {
  beforeEach(() => {
    mocks.searchParams = new URLSearchParams()
    mocks.lastShellProps = null
  })

  it("renders default unscoped demo when query params are absent", () => {
    const { container } = render(createElement(DemoPage))
    expect(container.querySelector('[data-testid="demo-shell"]')).not.toBeNull()
    expect(mocks.lastShellProps).toMatchObject({
      shellThemeScope: undefined,
      serverThemeMap: undefined,
    })
  })

  it("parses tn, theme, and serverTheme query params via useSearchParams()", () => {
    mocks.searchParams = new URLSearchParams("tn=dark&theme=ai-builders&serverTheme=festive-lights:dark")
    const { container } = render(createElement(DemoPage))
    const root = container.firstElementChild as HTMLElement
    expect(root.getAttribute("data-tn-mode")).toBe("dark")
    expect(mocks.lastShellProps).toMatchObject({
      shellThemeScope: expect.objectContaining({
        scopeId: "shell",
        packId: "ai-builders",
        mode: "dark",
      }),
      serverThemeMap: {
        "demo-studio": JSON.stringify({ v: 1, pack: "festive-lights", mode: "dark" }),
      },
    })
  })
})
