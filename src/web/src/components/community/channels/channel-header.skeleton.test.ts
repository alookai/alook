import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { tid } from "@/lib/community/testids"
import { ChannelHeaderSkeleton } from "./channel-header"

type ChannelHeaderSkeletonProps = NonNullable<Parameters<typeof ChannelHeaderSkeleton>[0]>

describe("ChannelHeaderSkeleton", () => {
  it("matches the thread Back footprint on desktop without interactive controls", () => {
    const html = renderToStaticMarkup(
      createElement<ChannelHeaderSkeletonProps>(ChannelHeaderSkeleton, { kind: "thread" }),
    )
    const leadingClasses = html.match(/data-slot="loading-mobile-leading"[^>]*class="([^"]*)"/)?.[1]

    expect(leadingClasses).toContain("size-11")
    expect(leadingClasses).toContain("sm:ml-0")
    expect(leadingClasses).toContain("sm:size-7")
    expect(leadingClasses?.includes("sm:hidden")).toBe(false)
    expect(html).not.toContain("<button")
  })

  it("renders inert mobile Back geometry without interaction", () => {
    const html = renderToStaticMarkup(createElement(ChannelHeaderSkeleton))

    expect(html).toContain(`data-testid="${tid.messageHeaderLeadingLoading}"`)
    expect(html).toContain('data-slot="loading-mobile-leading"')
    expect(html).toContain('data-slot="message-header-identity"')
    expect(html).toContain('data-slot="message-header-actions"')
    expect(html).toMatch(/class="[^"]*-ml-3[^"]*size-11[^"]*sm:hidden[^"]*"/)
    expect(html).toMatch(/class="[^"]*size-6[^"]*rounded-md[^"]*"/)
    expect(html).toMatch(/data-slot="message-header-actions"[^>]*class="[^"]*gap-0\.5[^"]*"/)
    expect(html).not.toContain('data-slot="separator"')
    expect(html).not.toContain("ml-0.5")
    expect(html).not.toContain("<button")
    expect(html).not.toContain('aria-label="Back"')
  })

  it.each([
    [{}, 6],
    [{ kind: "forum" as const }, 5],
    [{ kind: "thread" as const }, 6],
  ])("reserves the authoritative action footprint for %o", (props, skeletonCount) => {
    const html = renderToStaticMarkup(createElement<ChannelHeaderSkeletonProps>(ChannelHeaderSkeleton, props))
    expect(html.match(/data-slot="skeleton"/g)).toHaveLength(skeletonCount)
    expect(html.includes('data-slot="separator"')).toBe(false)
    expect(html.includes("data-channel-header-icon")).toBe(false)
  })
})
