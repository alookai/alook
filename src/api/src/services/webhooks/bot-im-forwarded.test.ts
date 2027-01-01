import { describe, expect, it } from "vitest"
import { parseFeishuInboundEvent } from "./bot-im-feishu"
import { parseSlackInboundImEvent } from "./bot-im-slack"
import { parseTelegramInboundUpdate } from "./bot-im-telegram"

function makeTelegramUpdate(msgOverrides: Record<string, unknown>) {
  return {
    update_id: 1001,
    message: {
      message_id: 55,
      date: 1700000000,
      from: { id: 42, is_bot: false, first_name: "Owner", username: "owner" },
      chat: { id: 42, type: "private" },
      text: "Forwarded payload",
      ...msgOverrides,
    },
  }
}

function makeSlackEvent(eventOverrides: Record<string, unknown>) {
  return {
    type: "event_callback",
    event_id: "EvFwd1",
    event: {
      type: "message",
      channel: "D123",
      channel_type: "im",
      user: "U_OWNER",
      ts: "1700000000.000100",
      ...eventOverrides,
    },
  }
}

function makeFeishuEvent(msgOverrides: Record<string, unknown>) {
  return {
    header: { event_id: "evt_fs_1", event_type: "im.message.receive_v1", token: "vtok" },
    event: {
      sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } },
      message: {
        message_id: "om_1",
        chat_id: "oc_1",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "hello" }),
        create_time: "1700000000000",
        ...msgOverrides,
      },
    },
  }
}

describe("IM forwarded-message parsers (Telegram, Slack, Feishu)", () => {
  describe("Telegram parseTelegramInboundUpdate", () => {
    it("leaves normal non-forwarded messages without forwarded metadata", () => {
      const res = parseTelegramInboundUpdate(makeTelegramUpdate({ text: "Direct hello" }))
      expect(res.kind).toBe("message")
      if (res.kind !== "message") return
      expect(res.message.forwarded).toBeUndefined()
    })

    it("parses Bot API 7.0+ forward_origin across all 4 variants and fails closed on unknown types", () => {
      const cases = [
        {
          forward_origin: {
            type: "user",
            date: 1700000010,
            sender_user: { id: 9, first_name: "Alice", last_name: "Wu", username: "alicew" },
          },
          expected: {
            originType: "user",
            from: "Alice Wu (@alicew)",
            originalDate: new Date(1700000010 * 1000).toISOString(),
          },
        },
        {
          forward_origin: {
            type: "user",
            date: 0,
            sender_user: { id: 10, first_name: "Bob" },
          },
          expected: { originType: "user", from: "Bob" },
        },
        {
          forward_origin: {
            type: "user",
            sender_user: { id: 11, username: "carol" },
          },
          expected: { originType: "user", from: "@carol" },
        },
        {
          forward_origin: {
            type: "user",
            sender_user: { id: 12 },
          },
          expected: { originType: "user", from: "user:12" },
        },
        {
          forward_origin: {
            type: "user",
            sender_user: null,
          },
          expected: { originType: "user" },
        },
        {
          forward_origin: {
            type: "hidden_user",
            date: 1700000020,
            sender_user_name: "Hidden Sender",
          },
          expected: {
            originType: "hidden_user",
            from: "Hidden Sender",
            originalDate: new Date(1700000020 * 1000).toISOString(),
          },
        },
        {
          forward_origin: {
            type: "chat",
            date: 1700000030,
            sender_chat: { id: -1001, title: "Ops Group" },
            author_signature: "Lead",
          },
          expected: {
            originType: "chat",
            from: "Ops Group (Lead)",
            originalDate: new Date(1700000030 * 1000).toISOString(),
          },
        },
        {
          forward_origin: {
            type: "chat",
            sender_chat: { id: -1002, username: "ops_chat" },
          },
          expected: { originType: "chat", from: "@ops_chat" },
        },
        {
          forward_origin: {
            type: "chat",
            sender_chat: { id: -1003 },
          },
          expected: { originType: "chat", from: "chat:-1003" },
        },
        {
          forward_origin: {
            type: "channel",
            date: 1700000040,
            chat: { id: -1009, title: "Security Alerts" },
            author_signature: "BotAdmin",
          },
          expected: {
            originType: "channel",
            from: "Security Alerts (BotAdmin)",
            originalDate: new Date(1700000040 * 1000).toISOString(),
          },
        },
        {
          forward_origin: {
            type: "channel",
            chat: null,
            author_signature: "SoloSig",
          },
          expected: { originType: "channel", from: "SoloSig" },
        },
        {
          forward_origin: {
            type: "future_bot_api_variant",
            date: 1700000050,
          },
          expected: {
            originType: "unknown",
            originalDate: new Date(1700000050 * 1000).toISOString(),
          },
        },
      ]

      for (const tc of cases) {
        const res = parseTelegramInboundUpdate(makeTelegramUpdate({ forward_origin: tc.forward_origin }))
        expect(res.kind).toBe("message")
        if (res.kind !== "message") continue
        expect(res.message.forwarded).toEqual(tc.expected)
      }
    })

    it("parses legacy forward_from*, forward_date, is_automatic_forward, and forwarded media-only messages", () => {
      const legacyUser = parseTelegramInboundUpdate(
        makeTelegramUpdate({
          forward_from: { id: 77, first_name: "Legacy", username: "leg" },
          forward_date: 1700000060,
        }),
      )
      expect(legacyUser.kind === "message" && legacyUser.message.forwarded).toEqual({
        originType: "user",
        from: "Legacy (@leg)",
        originalDate: new Date(1700000060 * 1000).toISOString(),
      })

      const legacyChannel = parseTelegramInboundUpdate(
        makeTelegramUpdate({
          forward_from_chat: { id: -2001, type: "channel", title: "News" },
          forward_signature: "Editor",
          forward_date: 1700000070,
        }),
      )
      expect(legacyChannel.kind === "message" && legacyChannel.message.forwarded).toEqual({
        originType: "channel",
        from: "News (Editor)",
        originalDate: new Date(1700000070 * 1000).toISOString(),
      })

      const legacyGroup = parseTelegramInboundUpdate(
        makeTelegramUpdate({
          forward_from_chat: { id: -2002, type: "supergroup", title: "Dev Group" },
        }),
      )
      expect(legacyGroup.kind === "message" && legacyGroup.message.forwarded).toEqual({
        originType: "chat",
        from: "Dev Group",
      })

      const legacyHidden = parseTelegramInboundUpdate(
        makeTelegramUpdate({
          forward_sender_name: "Private User",
          forward_date: 1700000080,
        }),
      )
      expect(legacyHidden.kind === "message" && legacyHidden.message.forwarded).toEqual({
        originType: "hidden_user",
        from: "Private User",
        originalDate: new Date(1700000080 * 1000).toISOString(),
      })

      const autoForwardPhoto = parseTelegramInboundUpdate(
        makeTelegramUpdate({
          text: undefined,
          photo: [{ file_id: "photo_1", file_size: 1234 }],
          is_automatic_forward: true,
        }),
      )
      expect(autoForwardPhoto.kind).toBe("message")
      if (autoForwardPhoto.kind === "message") {
        expect(autoForwardPhoto.message.text).toBe("")
        expect(autoForwardPhoto.message.media).toHaveLength(1)
        expect(autoForwardPhoto.message.forwarded).toEqual({ originType: "unknown" })
      }
    })
  })

  describe("Slack parseSlackInboundImEvent", () => {
    it("parses comment-less is_share forwards without dropping them as missing_fields", () => {
      const res = parseSlackInboundImEvent(
        makeSlackEvent({
          text: "",
          attachments: [
            {
              is_share: true,
              author_name: "Alice",
              channel_name: "security",
              text: "Approve wire transfer",
              ts: "1700000010.500",
            },
          ],
        }),
      )
      expect(res.kind).toBe("message")
      if (res.kind !== "message") return
      expect(res.message.text).toBe("Approve wire transfer")
      expect(res.message.forwarded).toEqual({
        originType: "share",
        from: "Alice in #security",
        originalDate: new Date(1700000010500).toISOString(),
      })
    })

    it("preserves user comment + shared block text, deduplicates identical text, and extracts shared files", () => {
      const res = parseSlackInboundImEvent(
        makeSlackEvent({
          text: "Please review this alert",
          files: [
            {
              url_private_download: "https://files.slack.com/files-pri/T1-F1/top.txt",
              name: "top.txt",
              mimetype: "text/plain",
              size: 10,
            },
          ],
          attachments: [
            {
              is_share: true,
              author_subname: "Bob",
              text: "Run diagnostic script",
              files: [
                {
                  url_private_download: "https://files.slack.com/files-pri/T1-F1/top.txt",
                  name: "top.txt",
                  mimetype: "text/plain",
                  size: 10,
                },
                {
                  url_private: "https://files.slack.com/files-pri/T1-F2/shared.png",
                  name: "shared.png",
                  mimetype: "image/png",
                  size: 42,
                },
              ],
            },
            {
              is_msg_unfurl: true,
              channel_name: "incidents",
              fallback: "Please review this alert",
            },
          ],
        }),
      )
      expect(res.kind).toBe("message")
      if (res.kind !== "message") return
      expect(res.message.text).toBe("Please review this alert")
      expect(res.message.media.map((m) => m.filename)).toEqual(["top.txt", "shared.png"])
      expect(res.message.forwarded).toEqual({
        originType: "share",
        from: "Bob",
        items: [
          { from: "Bob", text: "Run diagnostic script" },
          { from: "#incidents" },
        ],
      })
    })

    it("parses is_msg_unfurl with footer/pretext fallback and ignores plain web-link unfurls", () => {
      const unfurl = parseSlackInboundImEvent(
        makeSlackEvent({
          text: "",
          attachments: [
            {
              is_msg_unfurl: true,
              footer: "Posted in #general",
              pretext: "Shared pretext body",
            },
          ],
        }),
      )
      expect(unfurl.kind).toBe("message")
      if (unfurl.kind === "message") {
        expect(unfurl.message.text).toBe("Shared pretext body")
        expect(unfurl.message.forwarded).toEqual({
          originType: "share",
          from: "Posted in #general",
        })
      }

      const plainWebUnfurl = parseSlackInboundImEvent(
        makeSlackEvent({
          text: "Check https://example.com",
          attachments: [
            {
              title: "Example Domain",
              text: "Web preview",
              from_url: "https://example.com",
            },
          ],
        }),
      )
      expect(plainWebUnfurl.kind).toBe("message")
      if (plainWebUnfurl.kind === "message") {
        expect(plainWebUnfurl.message.forwarded).toBeUndefined()
      }

      const emptyPlainUnfurl = parseSlackInboundImEvent(
        makeSlackEvent({
          text: "",
          attachments: [{ title: "Only web unfurl" }],
        }),
      )
      expect(emptyPlainUnfurl).toEqual({ kind: "ignore", reason: "missing_fields" })

      const mediaOnlyShare = parseSlackInboundImEvent(
        makeSlackEvent({
          text: "",
          attachments: [{ is_share: true, author_id: "U_ORIG" }],
        }),
      )
      expect(mediaOnlyShare.kind).toBe("message")
      if (mediaOnlyShare.kind === "message") {
        expect(mediaOnlyShare.message.text).toBe("")
        expect(mediaOnlyShare.message.forwarded).toEqual({
          originType: "share",
          from: "U_ORIG",
        })
      }
    })
  })

  describe("Feishu parseFeishuInboundEvent", () => {
    it("tags merge_forward with synchronous safe placeholder with or without content.text", () => {
      const withText = parseFeishuInboundEvent(
        makeFeishuEvent({
          message_type: "merge_forward",
          content: JSON.stringify({ text: "Merged and Forwarded Message" }),
        }),
        "vtok",
      )
      expect(withText.kind).toBe("message")
      if (withText.kind === "message") {
        expect(withText.message.text).toBe("Merged and Forwarded Message")
        expect(withText.message.forwarded).toEqual({
          originType: "merge_forward",
          note: "Merged forwarded chat history (sub-messages not expanded)",
        })
      }

      const emptyContent = parseFeishuInboundEvent(
        makeFeishuEvent({
          message_type: "merge_forward",
          content: JSON.stringify({}),
        }),
        "vtok",
      )
      expect(emptyContent.kind).toBe("message")
      if (emptyContent.kind === "message") {
        expect(emptyContent.message.text).toBe("Merged and forwarded message")
        expect(emptyContent.message.forwarded?.originType).toBe("merge_forward")
      }
    })

    it("never misclassifies normal replies with parent_id and root_id as forwarded", () => {
      const reply = parseFeishuInboundEvent(
        makeFeishuEvent({
          parent_id: "om_parent_1",
          root_id: "om_root_1",
          message_type: "text",
          content: JSON.stringify({ text: "Normal thread reply" }),
        }),
        "vtok",
      )
      expect(reply.kind).toBe("message")
      if (reply.kind !== "message") return
      expect(reply.message.text).toBe("Normal thread reply")
      expect(reply.message.forwarded).toBeUndefined()
    })
  })
})
