import { createElement, type ComponentProps } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { Skeleton } from "./skeleton"

describe("Skeleton", () => {
  it("renders a server-safe clipped shimmer surface without legacy animate-pulse", () => {
    const html = renderToStaticMarkup(createElement(Skeleton))

    expect(html).toContain('data-slot="skeleton"')
    expect(html).toContain('data-skeleton-shimmer="true"')
    expect(html).toContain("relative")
    expect(html).toContain("isolate")
    expect(html).toContain("overflow-hidden")
    expect(html).toContain("bg-muted")
    expect(html).not.toContain("animate-pulse")
  })

  it("keeps shimmer opt-in attribute when a caller overrides data-slot while still allowing static opt-out", () => {
    const html = renderToStaticMarkup(
      createElement(Skeleton, {
        "data-slot": "loading-back-placeholder",
        className: "size-7 animate-none",
      } as ComponentProps<"div"> & { "data-slot": string }),
    )

    expect(html).toContain('data-slot="loading-back-placeholder"')
    expect(html).not.toContain('data-slot="skeleton"')
    expect(html).toContain('data-skeleton-shimmer="true"')
    expect(html).toContain("animate-none")
  })

  it("lets caller positioning, radius, background, and static opt-out utilities override defaults", () => {
    const html = renderToStaticMarkup(
      createElement(Skeleton, {
        className: "absolute inset-0 rounded-none bg-muted/70 animate-none",
      }),
    )

    expect(html).toContain("absolute")
    expect(html).not.toContain("relative")
    expect(html).toContain("rounded-none")
    expect(html).not.toContain("rounded-md")
    expect(html).toContain("bg-muted/70")
    expect(html).toContain("animate-none")
  })
})
