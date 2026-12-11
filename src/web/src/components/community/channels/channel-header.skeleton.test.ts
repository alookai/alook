import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { tid } from "@/lib/community/testids"
import { ChannelHeaderSkeleton } from "./channel-header"

describe("ChannelHeaderSkeleton", () => {
  it.each([false, true])("matches the thread Back footprint on desktop in compact mode %s", (compactActions) => {
    const html = renderToStaticMarkup(createElement(ChannelHeaderSkeleton, { kind: "thread", compactActions }))
    const leadingClasses = html.match(/data-slot="loading-mobile-leading"[^>]*class="([^"]*)"/)?.[1]

    expect(leadingClasses).toContain("size-11")
    expect(leadingClasses?.includes("sm:hidden")).toBe(compactActions)
    expect(html).not.toContain("<button")
  })

  it("pre-emits both action slots in one pending thread header without interactive controls", () => {
    const html = renderToStaticMarkup(createElement(ChannelHeaderSkeleton, { kind: "thread", layoutPending: true }))
    expect(html.match(/data-slot="message-header-identity"/g)).toHaveLength(1)
    expect(html.match(/data-slot="message-header-actions"/g)).toHaveLength(1)
    expect(html.match(/data-thread-panel-actions/g)).toHaveLength(1)
    expect(html.match(/data-channel-header-full/g)).toHaveLength(2)
    expect(html.match(/data-slot="skeleton"/g)).toHaveLength(8)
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
    [{ kind: "thread" as const, compactActions: true }, 5],
  ])("reserves the authoritative action footprint for %o", (props, skeletonCount) => {
    const html = renderToStaticMarkup(createElement(ChannelHeaderSkeleton, props))
    expect(html.match(/data-slot="skeleton"/g)).toHaveLength(skeletonCount)
    expect(html.includes('data-slot="separator"')).toBe(false)
  })
})
