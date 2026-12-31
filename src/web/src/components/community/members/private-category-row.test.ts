import { afterEach, describe, it, expect, vi } from "vitest"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { PrivateCategoryRow } from "./private-category-row"
import {
  getPrivateCategoryLabel,
  getPrivateCategoryDesc,
  getPrivateCategoryLockedSuffix,
} from "@/lib/community/channels/category-copy"

const render = (props: Parameters<typeof PrivateCategoryRow>[0]) =>
  renderToStaticMarkup(createElement(PrivateCategoryRow, props))

afterEach(() => {
  setLocale("en", { reload: false })
})

describe("PrivateCategoryRow", () => {
  it("always renders the shared label", () => {
    expect(render({ isPrivate: false })).toContain(getPrivateCategoryLabel())
  })

  it("shows the fixed description regardless of toggle state", () => {
    expect(render({ isPrivate: false, onToggle: vi.fn() })).toContain(getPrivateCategoryDesc())
    expect(render({ isPrivate: true, onToggle: vi.fn() })).toContain(getPrivateCategoryDesc())
  })

  it("renders a Switch when onToggle is provided", () => {
    expect(render({ isPrivate: false, onToggle: vi.fn() })).toContain('data-slot="switch"')
  })

  it("hides the Switch and appends the locked suffix in read-only mode", () => {
    const html = render({ isPrivate: true, locked: true })
    expect(html).not.toContain('data-slot="switch"')
    expect(html).toContain(getPrivateCategoryDesc())
    expect(html).toContain(getPrivateCategoryLockedSuffix())
  })

  it("does not claim admins can see private channels", () => {
    expect(getPrivateCategoryDesc().toLowerCase()).not.toContain("admin")
  })

  it("draws its copy from the shared catalog helpers", () => {
    expect(getPrivateCategoryDesc()).toBe(
      "Channels created here are private by default — only the creator and invited members can see them.",
    )
  })

  it("renders localized category copy when locale changes", () => {
    setLocale("zh-CN", { reload: false })
    const html = render({ isPrivate: true, locked: true })
    expect(html).toContain(m.community_channels_category_private())
    expect(html).toContain(m.community_channels_category_private_desc())
    expect(html).toContain(m.community_channels_category_private_locked())
  })
})
