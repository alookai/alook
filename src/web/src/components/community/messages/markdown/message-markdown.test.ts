import { describe, it, expect, vi } from "vitest"
import {
  extractInviteTokens,
  mentionNameFromText,
  buildMdComponents,
  MD_ALLOWED_TAGS,
  MD_COMPONENTS,
  MD_LITERAL_TAGS,
} from "./message-markdown"
import { InlineQuoteRefPill } from "./inline-quote-pill"
import { RemoteMarkdownImage } from "@/components/remote-image/remote-markdown-image"

// `components.mention(...)` returns a plain React element (JSX under the
// hood) — inspecting `.props` here reaches into the MentionPill it wraps
// without a jsdom/testing-library render pass (this repo runs vitest under
// node, see the other describe blocks in this file).
type MentionElement = { props: { onClick?: (e: unknown) => void; canonicalText?: string } }
type MentionRenderer = (props: Record<string, unknown> & { children?: React.ReactNode }) => MentionElement

function renderMention(
  component: (typeof MD_COMPONENTS)[string],
  props: Record<string, unknown> & { children?: React.ReactNode },
): MentionElement {
  return (component as unknown as MentionRenderer)(props)
}

describe("mentionNameFromText", () => {
  it("strips the leading @", () => {
    expect(mentionNameFromText("@Gus")).toBe("Gus")
  })

  it("strips a trailing #0042 discriminator", () => {
    expect(mentionNameFromText("@Gus#0042")).toBe("Gus")
  })

  it("strips a widened 5+ digit discriminator (variable-width disc)", () => {
    // Variable-width disc (A): a 5-digit tag is valid, so it strips off the
    // display name just like a 4-digit one.
    expect(mentionNameFromText("@Gus#00423")).toBe("Gus")
  })

  it("leaves @everyone as-is (no discriminator to strip)", () => {
    expect(mentionNameFromText("@everyone")).toBe("everyone")
  })
})

describe("buildMdComponents — mention pill onClick wiring", () => {
  it("keeps the shared remote image adapter in static and callback component maps", () => {
    expect(MD_COMPONENTS.img).toBe(RemoteMarkdownImage)
    expect(buildMdComponents(vi.fn()).img).toBe(RemoteMarkdownImage)
  })

  it("wires onClick to call onOpenProfile with the name (no @, no #dddd) and no discriminator when the tag wasn't stashed", () => {
    const onOpenProfile = vi.fn()
    const components = buildMdComponents(onOpenProfile)
    const el = renderMention(components.mention, { children: "@Gus#0042" })
    const fakeEvent = {} as never
    el.props.onClick?.(fakeEvent)
    expect(onOpenProfile).toHaveBeenCalledWith("Gus", fakeEvent, undefined)
  })

  it("forwards the stashed data-tag discriminator so same-named members can be disambiguated", () => {
    const onOpenProfile = vi.fn()
    const components = buildMdComponents(onOpenProfile)
    const el = renderMention(components.mention, { children: "@Gus", "data-tag": "0042" })
    const fakeEvent = {} as never
    el.props.onClick?.(fakeEvent)
    expect(onOpenProfile).toHaveBeenCalledWith("Gus", fakeEvent, "0042")
    expect(el.props.canonicalText).toBe("@Gus#0042")
  })

  it("does not wire onClick for @everyone", () => {
    const onOpenProfile = vi.fn()
    const components = buildMdComponents(onOpenProfile)
    const el = renderMention(components.mention, { children: "@everyone", "data-everyone": "1" })
    expect(el.props.onClick).toBeUndefined()
    expect(el.props.canonicalText).toBe("@everyone")
  })

  it("has no onClick when no onOpenProfile callback is given", () => {
    const components = buildMdComponents(undefined)
    const el = renderMention(components.mention, { children: "@Gus" })
    expect(el.props.onClick).toBeUndefined()
    expect(el.props.canonicalText).toBe("@Gus")
  })

  it("MD_COMPONENTS.mention (the static, no-callback default) has no onClick", () => {
    const el = renderMention(MD_COMPONENTS.mention, { children: "@Gus", "data-tag": "0042" })
    expect(el.props.onClick).toBeUndefined()
    expect(el.props.canonicalText).toBe("@Gus#0042")
  })

  it("allowlists inlinequote attributes, marks inlinequote as literal content, and wires InlineQuoteRefPill", () => {
    expect(MD_ALLOWED_TAGS.inlinequote).toEqual(["dataCanonicalText", "dataSourceRef"])
    expect(MD_LITERAL_TAGS).toContain("inlinequote")
    expect(MD_COMPONENTS.inlinequote).toBe(InlineQuoteRefPill)
    expect(buildMdComponents(vi.fn()).inlinequote).toBe(InlineQuoteRefPill)
  })
})

describe("extractInviteTokens", () => {
  it("extracts a bare-path token", () => {
    expect(extractInviteTokens("join /c/invite/abc123XYZ")).toEqual(["abc123XYZ"])
  })

  it("extracts a full-origin URL token", () => {
    expect(extractInviteTokens("https://alook.ai/c/invite/xY9k2vW7aQ")).toEqual([
      "xY9k2vW7aQ",
    ])
  })

  it("extracts tokens with underscore/dash (nanoid alphabet)", () => {
    expect(extractInviteTokens("/c/invite/ab_cd-EF12")).toEqual(["ab_cd-EF12"])
  })

  it("dedupes repeated tokens in the same message", () => {
    expect(
      extractInviteTokens(
        "/c/invite/abc123XYZ /c/invite/abc123XYZ /c/invite/other456",
      ),
    ).toEqual(["abc123XYZ", "other456"])
  })

  it("ignores tokens below the 6-char floor", () => {
    expect(extractInviteTokens("/c/invite/abc")).toEqual([])
  })

  it("returns [] when the message has no invite URL", () => {
    expect(extractInviteTokens("hello world")).toEqual([])
  })
})
