import { describe, expect, it, vi } from "vitest"
import {
  parseFeishuInboundEvent,
  parseSlackInboundImEvent,
  parseTelegramInboundUpdate,
  sendFeishuMessage,
  sendTelegramMessage,
} from "./bot-im.server"

describe("Cloud IM platform protocol alignment (Telegram / Feishu / Slack)", () => {
  it("Telegram: slices mention entities against untrimmed text, recognizes /cmd@bot, captures forum topic thread, and sets allow_sending_without_reply", async () => {
    const leadingSpace = parseTelegramInboundUpdate(
      {
        update_id: 2001,
        message: {
          message_id: 88,
          message_thread_id: 501,
          date: 1764330000,
          chat: { id: -1001234, type: "supergroup", title: "Eng" },
          from: { id: 42, is_bot: false, first_name: "Gus" },
          text: "   @my_alook_bot check CI",
          entities: [{ type: "mention", offset: 3, length: 13 }],
        },
      },
      "my_alook_bot",
    )
    expect(leadingSpace.kind).toBe("message")
    if (leadingSpace.kind === "message") {
      expect(leadingSpace.message.mentioned).toBe(true)
      expect(leadingSpace.message.replyTarget).toEqual({
        platform: "telegram",
        chatId: "-1001234",
        replyToMessageId: 88,
        messageThreadId: 501,
      })
    }

    const groupCommand = parseTelegramInboundUpdate(
      {
        update_id: 2002,
        message: {
          message_id: 89,
          date: 1764330001,
          chat: { id: -1001234, type: "group", title: "Eng" },
          from: { id: 42, is_bot: false, first_name: "Gus" },
          text: "/status@my_alook_bot",
          entities: [{ type: "bot_command", offset: 0, length: 20 }],
        },
      },
      "my_alook_bot",
    )
    expect(groupCommand.kind).toBe("message")
    if (groupCommand.kind === "message") {
      expect(groupCommand.message.mentioned).toBe(true)
    }

    const videoNote = parseTelegramInboundUpdate({
      update_id: 2003,
      message: {
        message_id: 90,
        date: 1764330002,
        chat: { id: 777, type: "private" },
        from: { id: 42, is_bot: false, first_name: "Gus" },
        video_note: { file_id: "vn_1", file_size: 1234 },
      },
    })
    expect(videoNote.kind).toBe("message")
    if (videoNote.kind === "message") {
      expect(videoNote.message.media[0]).toMatchObject({
        platform: "telegram",
        kind: "video",
        fileId: "vn_1",
      })
    }

    let sentBody: unknown = null
    const mockFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body))
      return new Response(JSON.stringify({ ok: true, result: { message_id: 900 } }), { status: 200 })
    }) as typeof fetch

    const res = await sendTelegramMessage(
      "tg_token",
      { platform: "telegram", chatId: "-1001234", replyToMessageId: 88, messageThreadId: 501 },
      "All green",
      mockFetch,
    )
    expect(res).toEqual({ ok: true, messageId: "900" })
    expect(sentBody).toEqual({
      chat_id: "-1001234",
      text: "All green",
      message_thread_id: 501,
      reply_to_message_id: 88,
      allow_sending_without_reply: true,
    })
  })

  it("Feishu: unwraps locale-nested post rich text, refreshes stale KV tenant token on 99991663, and falls back to chat_id when reply parent is unavailable", async () => {
    const parsed = parseFeishuInboundEvent({
      header: { event_id: "ev_post_1", event_type: "im.message.receive_v1", token: "vtok" },
      event: {
        sender: { sender_type: "user", sender_id: { open_id: "ou_1" } },
        message: {
          message_id: "om_1",
          chat_id: "oc_1",
          chat_type: "p2p",
          message_type: "post",
          create_time: "1764330000000",
          content: JSON.stringify({
            zh_cn: {
              title: "日报",
              content: [
                [
                  { tag: "text", text: "进展如下" },
                  { tag: "a", text: "PR", href: "https://example.com/pr/1" },
                  { tag: "at", user_name: "Alli" },
                ],
                [{ tag: "img", image_key: "img_k1" }],
              ],
            },
          }),
        },
      },
    }, "vtok")

    expect(parsed.kind).toBe("message")
    if (parsed.kind === "message") {
      expect(parsed.message.text).toBe("日报\n进展如下 PR (https://example.com/pr/1) @Alli")
      expect(parsed.message.media[0]).toMatchObject({
        platform: "feishu",
        kind: "image",
        fileKey: "img_k1",
      })
    }

    const kvStore = new Map<string, string>([["im:feishu:tat:trg_1:cn", "stale_token"]])
    const fakeEnv = {
      CACHE_KV: {
        get: vi.fn(async (k: string) => kvStore.get(k) ?? null),
        put: vi.fn(async (k: string, v: string) => {
          kvStore.set(k, v)
        }),
        delete: vi.fn(async (k: string) => {
          kvStore.delete(k)
        }),
      },
    } as unknown as Env

    const calls: string[] = []
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push(`${url} | ${String((init?.headers as Record<string, string> | undefined)?.authorization ?? "")}`)
      if (url.includes("/tenant_access_token/internal")) {
        return new Response(
          JSON.stringify({ code: 0, tenant_access_token: "fresh_token", expire: 7200 }),
          { status: 200 },
        )
      }
      if (url.includes("/messages/om_deleted/reply")) {
        const auth = (init?.headers as Record<string, string>)?.authorization
        if (auth === "Bearer stale_token") {
          return new Response(JSON.stringify({ code: 99991663, msg: "token expired" }), { status: 200 })
        }
        return new Response(JSON.stringify({ code: 230011, msg: "message recalled" }), { status: 200 })
      }
      if (url.includes("/messages?receive_id_type=chat_id")) {
        return new Response(JSON.stringify({ code: 0, data: { message_id: "om_fallback" } }), { status: 200 })
      }
      return new Response("not found", { status: 404 })
    }) as typeof fetch

    const res = await sendFeishuMessage(
      fakeEnv,
      "trg_1",
      "cn",
      "cli_app",
      "cli_secret",
      { platform: "feishu", chatId: "oc_1", messageId: "om_deleted" },
      "Reply text",
      mockFetch,
    )
    expect(res).toEqual({ ok: true, messageId: "om_fallback" })
    expect(kvStore.get("im:feishu:tat:trg_1:cn")).toBe("fresh_token")
    expect(calls.some((c) => c.includes("/messages?receive_id_type=chat_id"))).toBe(true)
  })

  it("Slack: drops non-chat system subtypes, keeps DM replies unthreaded unless already in a thread, and shares channel+ts delivery id across message & app_mention", () => {
    const joinEvent = parseSlackInboundImEvent({
      type: "event_callback",
      event_id: "Ev_join",
      event: {
        type: "message",
        subtype: "channel_join",
        user: "U1",
        channel: "C1",
        text: "<@U1> has joined the channel",
        ts: "1764330000.000100",
      },
    })
    expect(joinEvent).toEqual({ kind: "ignore", reason: "bot_self_message" })

    const dmEvent = parseSlackInboundImEvent({
      type: "event_callback",
      event_id: "Ev_dm",
      event: {
        type: "message",
        channel_type: "im",
        user: "U1",
        channel: "D123",
        text: "ping",
        ts: "1764330001.000200",
      },
    })
    expect(dmEvent.kind).toBe("message")
    if (dmEvent.kind === "message") {
      expect(dmEvent.message.replyTarget).toEqual({ platform: "slack", channel: "D123" })
    }

    const msgCallback = parseSlackInboundImEvent({
      type: "event_callback",
      event_id: "Ev_msg_1",
      event: {
        type: "message",
        channel_type: "channel",
        user: "U1",
        channel: "C99",
        text: "<@UBOT> status",
        ts: "1764330005.000300",
      },
    })
    const mentionCallback = parseSlackInboundImEvent({
      type: "event_callback",
      event_id: "Ev_mention_2",
      event: {
        type: "app_mention",
        user: "U1",
        channel: "C99",
        text: "<@UBOT> status",
        ts: "1764330005.000300",
      },
    })
    expect(msgCallback.kind).toBe("message")
    expect(mentionCallback.kind).toBe("message")
    if (msgCallback.kind === "message" && mentionCallback.kind === "message") {
      expect(msgCallback.message.externalDeliveryId).toBe("sl_C99_1764330005.000300")
      expect(mentionCallback.message.externalDeliveryId).toBe("sl_C99_1764330005.000300")
      expect(mentionCallback.message.replyTarget).toEqual({
        platform: "slack",
        channel: "C99",
        threadTs: "1764330005.000300",
      })
    }
  })
})
