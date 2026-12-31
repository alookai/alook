import { afterEach, describe, expect, it } from "vitest"
import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { localizeDeckItemLabel } from "./inbox-deck-gesture"

afterEach(() => {
  setLocale("en", { reload: false })
})

describe("localizeDeckItemLabel", () => {
  it("localizes known inbox deck labels and passes through unknown labels", () => {
    expect(localizeDeckItemLabel("unread channel")).toBe("unread channel")
    expect(localizeDeckItemLabel("marked message")).toBe("marked message")
    expect(localizeDeckItemLabel("custom card")).toBe("custom card")

    setLocale("zh-CN", { reload: false })
    expect(localizeDeckItemLabel("unread channel")).toBe(m.community_shell_inbox_deck_unread_channel())
    expect(localizeDeckItemLabel("marked message")).toBe(m.community_shell_inbox_deck_marked_message())
    expect(localizeDeckItemLabel("custom card")).toBe("custom card")
  })
})
