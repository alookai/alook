import { afterEach, describe, expect, it } from "vitest"
import { NOTIF_LEVELS } from "@alook/shared"
import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { getNotifLevelCopy } from "./notif-level-copy"

afterEach(() => {
  setLocale("en", { reload: false })
})

describe("getNotifLevelCopy", () => {
  it("maps every notification level in English while preserving wire display names", () => {
    expect(NOTIF_LEVELS.map((l) => [l.value, l.display, getNotifLevelCopy(l.value)])).toEqual([
      [
        "all",
        "All Messages",
        {
          label: "Every message",
          hint: "Notify for every new message",
        },
      ],
      [
        "mentions",
        "Only @mentions",
        {
          label: "Mentions only",
          hint: "Notify on @mentions and replies",
        },
      ],
      [
        "nothing",
        "Nothing",
        {
          label: "Muted",
          hint: "No inbox or push notifications",
        },
      ],
    ])
  })

  it("throws on an unexpected notification level via exhaustive guard", () => {
    expect(() => getNotifLevelCopy("invalid" as never)).toThrow()
  })

  it("localizes label and hint dynamically without changing shared wire values", () => {
    setLocale("zh-CN", { reload: false })
    expect(getNotifLevelCopy("all")).toEqual({
      label: m.community_channels_notif_level_all_label(),
      hint: m.community_channels_notif_level_all_hint(),
    })
    expect(getNotifLevelCopy("mentions")).toEqual({
      label: m.community_channels_notif_level_mentions_label(),
      hint: m.community_channels_notif_level_mentions_hint(),
    })
    expect(getNotifLevelCopy("nothing")).toEqual({
      label: m.community_channels_notif_level_muted_label(),
      hint: m.community_channels_notif_level_muted_hint(),
    })
    expect(NOTIF_LEVELS.map((l) => l.display)).toEqual([
      "All Messages",
      "Only @mentions",
      "Nothing",
    ])
  })
})
