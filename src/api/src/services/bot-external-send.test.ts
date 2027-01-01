import { describe, expect, it, vi } from "vitest"
import {
  sendFeishuAttachments,
  sendSlackAttachments,
  sendTelegramAttachments,
  type ApiExternalSendEnv,
  type ApiImOutboundAttachment,
} from "./bot-external-send"

const makeAtt = (filename: string, contentType = "text/plain"): ApiImOutboundAttachment => ({
  bytes: new Uint8Array([1, 2, 3]),
  filename,
  contentType,
  size: 3,
})

describe("bot-external-send partial-attachment resilience", () => {
  describe("Telegram sendTelegramAttachments", () => {
    it(
      "shifts caption and reply_to_message_id to the next succeeding attachment and redacts leaked URLs/tokens",
      async () => {
      const seenCalls: Array<{
        method: string
        caption: string | null
        replyTo: string | null
        threadId: string | null
      }> = []
      const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const s = String(url)
        const method = s.slice(s.lastIndexOf("/") + 1)
        const form = init?.body as FormData
        seenCalls.push({
          method,
          caption: (form.get("caption") as string | null) ?? null,
          replyTo: (form.get("reply_to_message_id") as string | null) ?? null,
          threadId: (form.get("message_thread_id") as string | null) ?? null,
        })
        if (seenCalls.length === 1) {
          return Response.json(
            { ok: false, error_code: 400, description: "Bad Request: PHOTO_INVALID_DIMENSIONS" },
            { status: 400 },
          )
        }
        if (seenCalls.length === 2) {
          throw new Error("network error calling https://api.telegram.org/bot99999:SECRET_TOKEN_123/sendDocument?x=1")
        }
        if (seenCalls.length === 3) {
          return Response.json({ ok: true, result: { message_id: 777 } })
        }
        return Response.json({ ok: false, error_code: 413, description: "Request Entity Too Large" }, { status: 413 })
      }) as unknown as typeof fetch

      const res = await sendTelegramAttachments(
        "99999:SECRET_TOKEN_123",
        { platform: "telegram", chatId: "12345", replyToMessageId: 42, messageThreadId: 9 },
        "Here are the files",
        [
          makeAtt("bad.png", "image/png"),
          makeAtt("net.txt", "text/plain"),
          makeAtt("ok.gif", "image/gif"),
          makeAtt("huge.mp4", "video/mp4"),
        ],
        fetchImpl,
      )

      expect(res).toEqual({
        ok: true,
        messageId: "777",
        attachmentCount: 1,
        failedAttachments: [
          {
            index: 0,
            filename: "bad.png",
            code: "unsupported_media",
            reason: "Bad Request: PHOTO_INVALID_DIMENSIONS",
          },
          {
            index: 1,
            filename: "net.txt",
            code: "network_error",
            reason: "network error calling [redacted-url]",
          },
          {
            index: 3,
            filename: "huge.mp4",
            code: "file_too_large",
            reason: "Request Entity Too Large",
          },
        ],
      })
      // Caption & reply_to shift across failed attempts 0 & 1, land on attempt 2, then clear before attempt 3.
      expect(seenCalls).toEqual([
        { method: "sendPhoto", caption: "Here are the files", replyTo: "42", threadId: "9" },
        { method: "sendDocument", caption: "Here are the files", replyTo: "42", threadId: "9" },
        { method: "sendAnimation", caption: "Here are the files", replyTo: "42", threadId: "9" },
        { method: "sendVideo", caption: null, replyTo: null, threadId: "9" },
      ])
    })

    it(
      "falls back to sendTelegramMessage when all attachments fail non-fatally and errors if fallback also fails",
      async () => {
      const methods: string[] = []
      const fetchOkFallback = vi.fn(async (url: string | URL | Request) => {
        const s = String(url)
        const method = s.slice(s.lastIndexOf("/") + 1)
        methods.push(method)
        if (method === "sendMessage") {
          return Response.json({ ok: true, result: { message_id: 888 } })
        }
        if (method === "sendVoice") {
          return Response.json({ ok: false, error_code: 408, description: "Gateway Timeout" }, { status: 408 })
        }
        return Response.json({ ok: false, error_code: 500, description: "Internal error" }, { status: 500 })
      }) as unknown as typeof fetch

      const okRes = await sendTelegramAttachments(
        "tok",
        { platform: "telegram", chatId: "123", replyToMessageId: 5 },
        "Fallback caption",
        [makeAtt("v.ogg", "audio/ogg"), makeAtt("a.mp3", "audio/mpeg")],
        fetchOkFallback,
      )
      expect(methods).toEqual(["sendVoice", "sendAudio", "sendMessage"])
      expect(okRes).toEqual({
        ok: true,
        messageId: "888",
        attachmentCount: 0,
        failedAttachments: [
          { index: 0, filename: "v.ogg", code: "timeout", reason: "Gateway Timeout" },
          { index: 1, filename: "a.mp3", code: "send_failed", reason: "Internal error" },
        ],
      })

      const failFallback = vi.fn(async () =>
        Response.json({ ok: false, error_code: 500, description: "down" }, { status: 500 }),
      ) as unknown as typeof fetch
      const failRes = await sendTelegramAttachments(
        "tok",
        { platform: "telegram", chatId: "123" },
        "Fallback caption",
        [makeAtt("a.txt")],
        failFallback,
      )
      expect(failRes).toEqual({ ok: false, error: "down" })
    })

    it(
      "stops remaining attachments on 429 after partial delivery and aborts fatally when nothing was sent",
      async () => {
      // Long text (> 1024) succeeds -> att0 succeeds -> att1 hits 429 -> att2 skipped (never calls fetch)
      const calls: string[] = []
      const fetchPartial429 = vi.fn(async (url: string | URL | Request) => {
        const method = String(url).slice(String(url).lastIndexOf("/") + 1)
        calls.push(method)
        if (method === "sendMessage") return Response.json({ ok: true, result: { message_id: 10 } })
        if (calls.length === 2) return Response.json({ ok: true, result: { message_id: 11 } })
        return Response.json(
          { ok: false, error_code: 429, description: "Too Many Requests: retry after 30" },
          { status: 429 },
        )
      }) as unknown as typeof fetch

      const partial = await sendTelegramAttachments(
        "tok",
        { platform: "telegram", chatId: "123" },
        "x".repeat(1100),
        [makeAtt("a.txt"), makeAtt("b.txt"), makeAtt("c.txt")],
        fetchPartial429,
      )
      expect(calls).toEqual(["sendMessage", "sendDocument", "sendDocument"])
      expect(partial).toEqual({
        ok: true,
        messageId: "11",
        attachmentCount: 1,
        failedAttachments: [
          { index: 1, filename: "b.txt", code: "rate_limited", reason: "Too Many Requests: retry after 30" },
          { index: 2, filename: "c.txt", code: "rate_limited", reason: "Too Many Requests: retry after 30" },
        ],
      })

      // Fatal errors when nothing has been delivered yet: 401, 403, 400 chat not found, 429 -> abort immediately!
      for (const [status, desc] of [
        [401, "Unauthorized"],
        [403, "Forbidden: bot was blocked by the user"],
        [400, "Bad Request: chat not found"],
        [429, "Too Many Requests"],
      ] as const) {
        const fatalFetch = vi.fn(async () =>
          Response.json({ ok: false, error_code: status, description: desc }, { status }),
        ) as unknown as typeof fetch
        const fatalRes = await sendTelegramAttachments(
          "tok",
          { platform: "telegram", chatId: "123" },
          "caption",
          [makeAtt("a.txt"), makeAtt("b.txt")],
          fatalFetch,
        )
        expect(fatalRes).toEqual({ ok: false, error: desc })
        expect(fatalFetch).toHaveBeenCalledTimes(1)
      }

      // 0-text + all attachments failed non-fatally -> returns error (never ok: true)
      const allFailedFetch = vi.fn(async () =>
        Response.json({ ok: false, error_code: 413, description: "too large" }, { status: 413 }),
      ) as unknown as typeof fetch
      const allFailedRes = await sendTelegramAttachments(
        "tok",
        { platform: "telegram", chatId: "123" },
        "",
        [makeAtt("a.txt")],
        allFailedFetch,
      )
      expect(allFailedRes).toEqual({ ok: false, error: "too large" })
    })
  })

  describe("Feishu sendFeishuAttachments", () => {
    it(
      "continues pipelineBounded on non-fatal upload/send failures in exact order and refreshes expired KV token once",
      async () => {
      let cachedToken = "t-stale-token-000000000001"
      const env: ApiExternalSendEnv = {
        CACHE_KV: {
          get: async () => cachedToken,
          put: async (_k: string, v: string) => {
            cachedToken = v
          },
          delete: async () => {
            cachedToken = ""
          },
        } as unknown as KVNamespace,
      }
      let refreshCount = 0
      const sentItems: string[] = []
      const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const s = String(url)
        if (s.includes("tenant_access_token")) {
          refreshCount += 1
          return Response.json({ code: 0, tenant_access_token: "t-fresh-token-000000000002", expire: 7200 })
        }
        const auth = (init?.headers as Record<string, string>)?.authorization ?? ""
        if (auth.includes("stale")) {
          return Response.json({ code: 99991663, msg: "token expired" }, { status: 401 })
        }
        if (s.includes("/im/v1/files")) {
          const name = String((init?.body as FormData).get("file_name") ?? "")
          if (name === "big.txt") return Response.json({ code: 234006, msg: "file exceeds size" }, { status: 400 })
          if (name === "bad.bin") return Response.json({ code: 234001, msg: "unsupported media" }, { status: 415 })
          return Response.json({ code: 0, data: { file_key: `fk_${name}` } })
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as { msg_type: string; content: string }
        const content = JSON.parse(body.content) as { text?: string; file_key?: string }
        if (content.file_key === "fk_sendfail.txt") {
          return Response.json({ code: 500, msg: "send failed" }, { status: 500 })
        }
        if (content.file_key === "fk_throw.txt") {
          throw new Error("timed out waiting for feishu")
        }
        sentItems.push(content.text ?? content.file_key ?? "")
        return Response.json({ code: 0, data: { message_id: `om_${sentItems.length}` } })
      }) as unknown as typeof fetch

      const res = await sendFeishuAttachments(
        env,
        "trig_1",
        "cn",
        "app_1",
        "sec_1",
        { platform: "feishu", chatId: "oc_1" },
        "Report attached",
        [
          makeAtt("big.txt"),
          makeAtt("ok1.txt"),
          makeAtt("sendfail.txt"),
          makeAtt("throw.txt"),
          makeAtt("bad.bin"),
          makeAtt("ok2.txt"),
        ],
        fetchImpl,
      )

      expect(refreshCount).toBe(1)
      expect(sentItems).toEqual(["Report attached", "fk_ok1.txt", "fk_ok2.txt"])
      expect(res).toEqual({
        ok: true,
        messageId: "om_3",
        attachmentCount: 2,
        failedAttachments: [
          { index: 0, filename: "big.txt", code: "file_too_large", reason: "file exceeds size" },
          { index: 2, filename: "sendfail.txt", code: "send_failed", reason: "send failed" },
          { index: 3, filename: "throw.txt", code: "timeout", reason: "timed out waiting for feishu" },
          { index: 4, filename: "bad.bin", code: "unsupported_media", reason: "unsupported media" },
        ],
      })
    })

    it(
      "refreshes expired token during upload/send, aborts on fatal 403/429/auth, and fails on 0-text all-failed",
      async () => {
      // Upload-stage token refresh (when text is empty) + media-send token refresh
      let authCalls = 0
      let sendExpiredOnce = true
      const fetchRefreshInMedia = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const s = String(url)
        if (s.includes("tenant_access_token")) {
          authCalls += 1
          return Response.json({
            code: 0,
            tenant_access_token: authCalls === 1 ? "t-first-token-000000000001" : "t-refreshed-token-000002",
            expire: 7200,
          })
        }
        if (s.includes("/im/v1/files")) {
          return Response.json({ code: 0, data: { file_key: "fk_1" } })
        }
        if (sendExpiredOnce) {
          sendExpiredOnce = false
          return Response.json({ code: 99991663, msg: "token expired" }, { status: 401 })
        }
        return Response.json({ code: 0, data: { message_id: "om_media_ok" } })
      }) as unknown as typeof fetch

      expect(
        await sendFeishuAttachments(
          {},
          "trig_2",
          "global",
          "app_1",
          "sec_1",
          { platform: "feishu", chatId: "oc_1" },
          "",
          [makeAtt("a.txt")],
          fetchRefreshInMedia,
        ),
      ).toEqual({ ok: true, messageId: "om_media_ok" })
      expect(authCalls).toBe(2)

      // Fatal 403 after text was delivered -> stops remaining and returns ok: true with failedAttachments
      const fetchPartial403 = vi.fn(async (url: string | URL | Request) => {
        const s = String(url)
        if (s.includes("tenant_access_token")) {
          return Response.json({
            code: 0,
            tenant_access_token: "t-ok-0000000000001",
            expire: 7200,
          })
        }
        if (s.includes("/im/v1/files")) {
          return Response.json({ code: 99991672, msg: "missing scope" }, { status: 403 })
        }
        return Response.json({ code: 0, data: { message_id: "om_text" } })
      }) as unknown as typeof fetch
      expect(
        await sendFeishuAttachments(
          {},
          "trig_3",
          "cn",
          "app_1",
          "sec_1",
          { platform: "feishu", chatId: "oc_1" },
          "Delivered text",
          [makeAtt("a.txt"), makeAtt("b.txt")],
          fetchPartial403,
        ),
      ).toEqual({
        ok: true,
        messageId: "om_text",
        attachmentCount: 0,
        failedAttachments: [
          { index: 0, filename: "a.txt", code: "api_error", reason: "missing scope" },
          { index: 1, filename: "b.txt", code: "api_error", reason: "missing scope" },
        ],
      })

      // Fatal 429 during media send with 0 text -> returns ok: false
      const fetchFatal429 = vi.fn(async (url: string | URL | Request) => {
        const s = String(url)
        if (s.includes("tenant_access_token")) {
          return Response.json({
            code: 0,
            tenant_access_token: "t-ok-0000000000001",
            expire: 7200,
          })
        }
        if (s.includes("/im/v1/files")) return Response.json({ code: 0, data: { file_key: "fk_1" } })
        return Response.json({ code: 99991429, msg: "rate limited" }, { status: 429 })
      }) as unknown as typeof fetch
      expect(
        await sendFeishuAttachments(
          {},
          "trig_4",
          "cn",
          "app_1",
          "sec_1",
          { platform: "feishu", chatId: "oc_1" },
          "",
          [makeAtt("a.txt")],
          fetchFatal429,
        ),
      ).toEqual({ ok: false, error: "rate limited" })

      // Upload refresh fails -> fatal error
      let refreshFailAuthCalls = 0
      const fetchUploadRefreshFail = vi.fn(async (url: string | URL | Request) => {
        if (String(url).includes("tenant_access_token")) {
          refreshFailAuthCalls += 1
          return refreshFailAuthCalls === 1
            ? Response.json({ code: 0, tenant_access_token: "t-bad-000000000001", expire: 7200 })
            : Response.json({ code: 10003, msg: "invalid app secret" }, { status: 401 })
        }
        return Response.json({ code: 99991663, msg: "expired" }, { status: 401 })
      }) as unknown as typeof fetch
      expect(
        await sendFeishuAttachments(
          {},
          "trig_5",
          "cn",
          "app_1",
          "sec_1",
          { platform: "feishu", chatId: "oc_1" },
          "",
          [makeAtt("a.txt")],
          fetchUploadRefreshFail,
        ),
      ).toEqual({ ok: false, error: "invalid app secret" })
    })
  })

  describe("Slack sendSlackAttachments", () => {
    it("completes surviving files with initial_comment when some attachments fail non-fatally", async () => {
      let completedBody: Record<string, unknown> | null = null
      const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const s = String(url)
        if (s.includes("getUploadURLExternal")) {
          const name = new URLSearchParams(String(init?.body ?? "")).get("filename") ?? ""
          if (name === "big.bin") return Response.json({ ok: false, error: "file_too_large" })
          if (name === "empty.txt") return Response.json({ ok: false, error: "zero_byte_file" })
          return Response.json({ ok: true, upload_url: `https://files.slack.com/${name}`, file_id: `F_${name}` })
        }
        if (s.includes("files.slack.com/")) {
          if (s.endsWith("xfer.txt")) return new Response("err", { status: 502 })
          return new Response("ok", { status: 200 })
        }
        completedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
        return Response.json({ ok: true, files: [{ id: "F_a.txt" }] })
      }) as unknown as typeof fetch

      const res = await sendSlackAttachments(
        "xoxb-1",
        { platform: "slack", channel: "C1", threadTs: "1700.1" },
        "Summary text",
        [makeAtt("a.txt"), makeAtt("big.bin"), makeAtt("empty.txt"), makeAtt("xfer.txt")],
        fetchImpl,
      )

      expect(completedBody).toEqual({
        files: [{ id: "F_a.txt", title: "a.txt" }],
        channel_id: "C1",
        thread_ts: "1700.1",
        initial_comment: "Summary text",
      })
      expect(res).toEqual({
        ok: true,
        messageId: "F_a.txt",
        attachmentCount: 1,
        failedAttachments: [
          {
            index: 1,
            filename: "big.bin",
            code: "file_too_large",
            reason: "Slack files.getUploadURLExternal failed: file_too_large",
          },
          {
            index: 2,
            filename: "empty.txt",
            code: "unsupported_media",
            reason: "Slack files.getUploadURLExternal failed: zero_byte_file",
          },
          {
            index: 3,
            filename: "xfer.txt",
            code: "upload_failed",
            reason: "Slack upload_url transfer failed (502)",
          },
        ],
      })
    })

    it(
      "falls back to sendSlackMessage on non-fatal upload/complete failures and aborts on fatal errors",
      async () => {
      // 1. All uploads fail non-fatally + text -> chat.postMessage fallback
      const postBodies: unknown[] = []
      const fetchFallback = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const s = String(url)
        if (s.includes("chat.postMessage")) {
          postBodies.push(JSON.parse(String(init?.body ?? "{}")))
          return Response.json({ ok: true, ts: "1700.99" })
        }
        return Response.json({ ok: false, error: "file_too_large" })
      }) as unknown as typeof fetch

      expect(
        await sendSlackAttachments(
          "xoxb-1",
          { platform: "slack", channel: "C1" },
          "Keep this text",
          [makeAtt("big.pdf")],
          fetchFallback,
        ),
      ).toEqual({
        ok: true,
        messageId: "1700.99",
        attachmentCount: 0,
        failedAttachments: [
          {
            index: 0,
            filename: "big.pdf",
            code: "file_too_large",
            reason: "Slack files.getUploadURLExternal failed: file_too_large",
          },
        ],
      })
      expect(postBodies).toEqual([{ channel: "C1", text: "Keep this text" }])

      // 2. completeUploadExternal fails non-fatally (500) + text -> chat.postMessage fallback merges failed files
      const fetchCompleteFallback = vi.fn(async (url: string | URL | Request) => {
        const s = String(url)
        if (s.includes("getUploadURLExternal")) {
          return Response.json({ ok: true, upload_url: "https://files.slack.com/ok", file_id: "F_1" })
        }
        if (s.includes("files.slack.com/")) return new Response("ok", { status: 200 })
        if (s.includes("completeUploadExternal")) return new Response("err", { status: 500 })
        return Response.json({ ok: true, ts: "1700.100" })
      }) as unknown as typeof fetch

      expect(
        await sendSlackAttachments(
          "xoxb-1",
          { platform: "slack", channel: "C1" },
          "Still send text",
          [makeAtt("a.txt")],
          fetchCompleteFallback,
        ),
      ).toEqual({
        ok: true,
        messageId: "1700.100",
        attachmentCount: 0,
        failedAttachments: [
          {
            index: 0,
            filename: "a.txt",
            code: "send_failed",
            reason: "Slack files.completeUploadExternal failed (500)",
          },
        ],
      })

      // 3. Fatal channel_not_found on completeUploadExternal -> aborts without chat.postMessage
      let postCalled = false
      const fetchCompleteFatal = vi.fn(async (url: string | URL | Request) => {
        const s = String(url)
        if (s.includes("getUploadURLExternal")) {
          return Response.json({ ok: true, upload_url: "https://files.slack.com/ok", file_id: "F_1" })
        }
        if (s.includes("files.slack.com/")) return new Response("ok", { status: 200 })
        if (s.includes("chat.postMessage")) {
          postCalled = true
          return Response.json({ ok: true, ts: "x" })
        }
        return Response.json({ ok: false, error: "channel_not_found" })
      }) as unknown as typeof fetch
      expect(
        await sendSlackAttachments(
          "xoxb-1",
          { platform: "slack", channel: "C_GONE" },
          "text",
          [makeAtt("a.txt")],
          fetchCompleteFatal,
        ),
      ).toEqual({ ok: false, error: "channel_not_found" })
      expect(postCalled).toBe(false)

      // 4. Fatal auth / rate limit on getUploadURLExternal -> aborts immediately
      for (const errCode of ["invalid_auth", "ratelimited", "channel_not_found"] as const) {
        const fatalFetch = vi.fn(async () => Response.json({ ok: false, error: errCode })) as unknown as typeof fetch
        expect(
          await sendSlackAttachments(
            "xoxb-1",
            { platform: "slack", channel: "C1" },
            "text",
            [makeAtt("a.txt")],
            fatalFetch,
          ),
        ).toEqual({ ok: false, error: `Slack files.getUploadURLExternal failed: ${errCode}` })
      }
    })
  })
})
