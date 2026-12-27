import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { ConversationResolutionPendingFrame } from "./conversation-resolution-pending-frame"

type PendingFrameProps = NonNullable<Parameters<typeof ConversationResolutionPendingFrame>[0]>

describe("ConversationResolutionPendingFrame", () => {
  it("uses the shared unresolved main visual", () => {
    const markup = renderToStaticMarkup(createElement(ConversationResolutionPendingFrame))

    expect(markup.match(/data-community-unresolved-main=""/g)).toHaveLength(1)
    expect(markup).not.toContain('data-slot="skeleton"')
    expect(markup).toContain('aria-label="Loading"')
    expect(markup).not.toContain("Connecting")
  })

  it("stays inert and exposes no speculative conversation content", () => {
    const markup = renderToStaticMarkup(createElement(ConversationResolutionPendingFrame))

    expect(markup).toContain('aria-busy="true"')
    expect(markup).toContain('aria-label="Resolving conversation"')
    expect(markup).toContain('data-community-conversation-subtype="unknown"')
    expect(markup).not.toContain("data-community-mobile-transition")
    expect(markup).toContain('<span class="sr-only">Resolving conversation</span>')
    expect(markup).not.toMatch(/<(?:header|button|a|form|textarea)\b/)
    expect(markup).not.toMatch(/Message|Forum|Thread|composer|previous channel/i)
  })

  it.each([
    ["text", "Loading conversation"],
    ["forum", "Loading forum"],
    ["thread", "Loading thread"],
  ] as const)("keeps a known %s transition on its typed skeleton", (subtype, label) => {
    const markup = renderToStaticMarkup(createElement<PendingFrameProps>(
      ConversationResolutionPendingFrame,
      { subtype },
    ))

    expect(markup).toContain(`data-community-conversation-subtype="${subtype}"`)
    expect(markup).toContain(`aria-label="${label}"`)
    expect(markup).not.toContain('data-community-conversation-subtype="unknown"')
  })

  it.each(["text", "thread"] as const)("aligns %s pending frame geometry with ConversationSurface 40px tail clearance", (subtype) => {
    const markup = renderToStaticMarkup(createElement<PendingFrameProps>(
      ConversationResolutionPendingFrame,
      { subtype },
    ))

    expect(markup).toContain('data-slot="community-conversation-surface"')
    expect(markup).toContain('data-slot="community-conversation-footer"')
    expect(markup).toContain('data-composer-occlusion="40"')
    expect(markup).toContain("height:40px")
  })

  it("unifies ForumListSkeleton post cards under one SkeletonGroup", () => {
    const markup = renderToStaticMarkup(createElement<PendingFrameProps>(
      ConversationResolutionPendingFrame,
      { subtype: "forum" },
    ))

    // 1 group for the toolbar + 1 unified group for the 3 post cards = 2 total.
    expect(markup.match(/data-skeleton-group=""/g)).toHaveLength(2)
  })
})
