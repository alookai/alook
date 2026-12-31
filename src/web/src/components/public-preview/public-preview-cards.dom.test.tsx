import React from "react"
import { afterEach, describe, expect, it } from "vitest"
import { setLocale } from "#paraglide/runtime"
import {
  community_messages_timeline_reply_many,
} from "#paraglide/messages/community_messages_timeline_reply_many"
import {
  community_messages_timeline_reply_one,
} from "#paraglide/messages/community_messages_timeline_reply_one"
import { render } from "@/test/react-dom-harness"
import { PublicForumView } from "./public-preview-cards"

describe("PublicForumView reply count localization", () => {
  afterEach(() => {
    setLocale("en", { reload: false })
  })

  it("localizes singular and plural reply counts across locales", () => {
    const posts = [
      {
        id: "p1",
        title: "Single reply post",
        preview: "Preview 1",
        messageCount: 1,
        authorName: "Alice",
        tags: ["Design"],
        participants: [{ id: "u1", name: "Alice" }],
      },
      {
        id: "p2",
        title: "Multi reply post",
        preview: "Preview 2",
        messageCount: 4,
        authorName: "Bob",
        tags: ["Engineering"],
        participants: [{ id: "u2", name: "Bob" }],
      },
    ]

    setLocale("en", { reload: false })
    const enView = render(React.createElement(PublicForumView, { posts, tags: ["Design"] }))
    expect(enView.getByText(community_messages_timeline_reply_one())).toBeInTheDocument()
    expect(enView.getByText(community_messages_timeline_reply_many({ count: "4" }))).toBeInTheDocument()
    enView.unmount()

    setLocale("zh-CN", { reload: false })
    const zhView = render(React.createElement(PublicForumView, { posts, tags: ["Design"] }))
    expect(zhView.getByText(community_messages_timeline_reply_one())).toBeInTheDocument()
    expect(zhView.getByText(community_messages_timeline_reply_many({ count: "4" }))).toBeInTheDocument()
  })
})
