import { describe, expect, it } from "vitest"
import {
  buildPushNotificationPayload,
  deriveDismissCollapseId,
  deriveNotificationId,
} from "./notification-payload"

function target(overrides: Partial<{
  messageId: string
  channelId: string
  serverId?: string
  seq?: number
  authorName: string
  content: string
  conversationKind: "dm" | "dm_thread" | "group_dm" | "group_dm_thread" | "channel" | "thread"
  serverName: string | null
  channelName: string | null
  parentChannelName: string | null
  attachments: Array<{ name: string; contentType: string | null; displayMode?: string | null }>
  serverSetup?: { requestId: string; name: string }
  botTrigger?: { requestId: string; targetName: string; action: "create" | "update" | "delete" }
}> = {}) {
  return {
    messageId: "message-1",
    channelId: "channel-1",
    authorName: "Alice",
    content: "**Hello** [there](https://example.test)\nnext line",
    conversationKind: "dm" as const,
    serverName: null,
    channelName: null,
    parentChannelName: null,
    attachments: [],
    ...overrides,
  }
}

describe("mobile notification payload", () => {
  it("derives a stable UUID-shaped ID from the user and message", async () => {
    const first = await deriveNotificationId({ messageId: "message-1", userId: "user-1" })
    const duplicate = await deriveNotificationId({ messageId: "message-1", userId: "user-1" })
    const otherUser = await deriveNotificationId({ messageId: "message-1", userId: "user-2" })

    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(duplicate).toBe(first)
    expect(otherUser).not.toBe(first)
  })

  it("uses the sender title and preview-only body for a DM", async () => {
    const payload = await buildPushNotificationPayload(target(), "user-1")

    expect(payload).toEqual({
      notificationId: payload.notificationId,
      title: "Alice",
      body: "Hello there next line",
      route: {
        notificationId: payload.notificationId,
        messageId: "message-1",
        targetId: "channel-1",
        targetKind: "dm",
        viewerUserId: "user-1",
      },
      rich: {
        senderName: "Alice",
        conversationTitle: "Alice",
        canDirectReply: false,
      },
    })
    expect(JSON.stringify(payload)).not.toContain("https://example.test")
  })

  it.each([
    [
      "named group chat",
      target({
        conversationKind: "group_dm",
        channelName: "Launch Crew",
      }),
      "Launch Crew",
    ],
    [
      "unnamed group chat",
      target({
        conversationKind: "group_dm",
        channelName: null,
      }),
      "Group chat",
    ],
    [
      "top-level channel",
      target({
        conversationKind: "channel",
        serverName: "Studio",
        channelName: "general",
      }),
      "Studio · #general",
    ],
    [
      "text-channel thread",
      target({
        conversationKind: "thread",
        serverName: "Studio",
        channelName: "Focused work",
        parentChannelName: "general",
      }),
      "Studio · #general · Focused work",
    ],
    [
      "forum post",
      target({
        conversationKind: "thread",
        serverName: "Studio",
        channelName: "Release notes",
        parentChannelName: "announcements",
      }),
      "Studio · #announcements · Release notes",
    ],
  ])("identifies the %s conversation in the title", async (_case, input, title) => {
    const payload = await buildPushNotificationPayload(input, "user-1")

    expect(payload.title).toBe(title)
    expect(payload.body).toBe("Alice: Hello there next line")
    expect(payload.route).toEqual({
      notificationId: payload.notificationId,
      messageId: "message-1",
      targetId: "channel-1",
      targetKind: input.conversationKind === "channel" || input.conversationKind === "thread" ? "server" : "dm",
      viewerUserId: "user-1",
    })
  })

  it("uses stable non-empty display fallbacks without changing the route", async () => {
    const payload = await buildPushNotificationPayload(target({
      authorName: "   ",
      conversationKind: "thread",
      serverName: "   ",
      channelName: null,
      parentChannelName: "   ",
    }), "user-1")

    expect(payload.title).toBe("Server · #Channel · Thread")
    expect(payload.body).toBe("Alook: Hello there next line")
    expect(payload.route.targetId).toBe("channel-1")
  })

  it.each([
    [["image/png"], "Photo"],
    [["video/mp4"], "Video"],
    [["audio/mpeg"], "Audio"],
    [["application/pdf"], "Attachment"],
    [[], "New message"],
  ])("uses an attachment-type fallback for %j", async (attachmentContentTypes, expected) => {
    const payload = await buildPushNotificationPayload(target({
      content: "  ",
      attachments: attachmentContentTypes.map(contentType => ({ name: "", contentType })),
    }), "user-1")
    expect(payload.body).toBe(expected)
  })

  it("prefixes server attachment fallbacks with the author", async () => {
    const payload = await buildPushNotificationPayload(target({
      content: "",
      conversationKind: "channel",
      serverName: "Studio",
      channelName: "general",
      attachments: [{ name: "", contentType: "image/png" }],
    }), "user-1")

    expect(payload.body).toBe("Alice: Photo")
  })

  it("includes positive integer seq, targetKind, and serverId in payload.route when present", async () => {
    const payload = await buildPushNotificationPayload(
      target({ conversationKind: "channel", serverId: "server-1", seq: 42 }),
      "user-1",
    )
    expect(payload.route).toEqual({
      notificationId: payload.notificationId,
      messageId: "message-1",
      targetId: "channel-1",
      targetKind: "server",
      viewerUserId: "user-1",
      serverId: "server-1",
      seq: 42,
    })
  })

  it("caps the complete author-prefixed body without splitting surrogate pairs", async () => {
    const payload = await buildPushNotificationPayload(target({
      conversationKind: "channel",
      serverName: "Studio",
      channelName: "general",
      content: `${"x".repeat(118)}😀tail`,
    }), "user-1")
    expect(payload.body.startsWith("Alice: ")).toBe(true)
    expect(payload.body.length).toBeLessThanOrEqual(120)
    expect(payload.body).not.toContain("�")
    expect(payload.body.endsWith("…")).toBe(true)
  })

  it("forwards serverSetup and botTrigger, renders stickers cleanly, and formats dm_thread titles", async () => {
    const setupPayload = await buildPushNotificationPayload(target({
      conversationKind: "channel",
      serverName: "Studio",
      channelName: "general",
      content: '{"raw":"ignored"}',
      serverSetup: { requestId: "ss_1", name: "Engineering" },
    }), "user-1")
    expect(setupPayload.body).toBe("Alice: Server setup request: Engineering")

    const triggerPayload = await buildPushNotificationPayload(target({
      conversationKind: "dm",
      content: '{"raw":"ignored"}',
      botTrigger: { requestId: "bt_1", targetName: "Daily Digest", action: "create" },
    }), "user-1")
    expect(triggerPayload.body).toBe("Trigger request: Daily Digest")

    const stickerPayload = await buildPushNotificationPayload(target({
      conversationKind: "dm_thread",
      channelName: "Release prep",
      content: "",
      attachments: [{ name: "raw_meme_42.webp", contentType: "image/webp", displayMode: "sticker" }],
    }), "user-1")
    expect(stickerPayload.title).toBe("Alice · Release prep")
    expect(stickerPayload.body).toBe("Sticker")
    expect(stickerPayload.route.targetKind).toBe("dm")
  })

  it("derives compact deterministic <= 64-byte collapse IDs per viewer/target/scope", async () => {
    const a = await deriveDismissCollapseId({ viewerUserId: "user-1", targetId: "ch-1" })
    const b = await deriveDismissCollapseId({ viewerUserId: "user-1", targetId: "ch-1" })
    const c = await deriveDismissCollapseId({ viewerUserId: "user-1", scope: "dm" })
    expect(a).toBe(b)
    expect(a).not.toBe(c)
    expect(a.length).toBeLessThanOrEqual(64)
    expect(a).toMatch(/^dismiss-[0-9a-f]{32}$/)
  })

  it("attaches sanitized rich metadata with 10-min HMAC-signed avatar/media URLs and omits them when hidden or unsigned", async () => {
    const secret = "test-push-media-signing-secret-32chars"
    const richTarget = {
      ...target({
        authorName: "Alli#4321",
        conversationKind: "channel",
        serverName: "Alook",
        channelName: "release",
      }),
      authorId: "usr_alli",
      authorAvatarUrl: "/api/community/users/usr_alli/avatar?v=4",
      firstMediaThumb: {
        attachmentId: "att_1",
        kind: "thumb" as const,
        r2Key: `attachment-thumbnails/sha256/${"a".repeat(64)}`,
        contentType: "image/jpeg",
        sizeBytes: 12_345,
      },
      canDirectReply: true,
    }

    const signed = await buildPushNotificationPayload(richTarget, "user-1", undefined, {
      mediaSigningSecret: secret,
      publicUrl: "https://alook.ai/app",
      nowSec: 1_700_000_000,
    })
    expect(signed.rich).toMatchObject({
      senderId: "usr_alli",
      senderName: "Alli",
      conversationTitle: "Alook · #release",
      canDirectReply: true,
    })
    expect(signed.rich?.senderAvatarUrl).toMatch(/^https:\/\/alook\.ai\/api\/community\/users\/usr_alli\/avatar\?v=4&exp=1700000600&sig=/)
    expect(signed.rich?.mediaThumbUrl).toMatch(/^https:\/\/alook\.ai\/media\/v1\/c\/channel-1\/a\/att_1\/thumb\//)

    // Unsafe publicUrl falls back to relative signed path; localhost http is allowed in dev.
    const unsafeOrigin = await buildPushNotificationPayload(richTarget, "user-1", undefined, {
      mediaSigningSecret: secret,
      publicUrl: "http://evil.example",
      nowSec: 1_700_000_000,
    })
    expect(unsafeOrigin.rich?.senderAvatarUrl?.startsWith("/api/community/users/")).toBe(true)

    const localDev = await buildPushNotificationPayload(richTarget, "user-1", undefined, {
      mediaSigningSecret: secret,
      publicUrl: "http://localhost:3000",
      nowSec: 1_700_000_000,
    })
    expect(localDev.rich?.senderAvatarUrl?.startsWith("http://localhost:3000/api/community/users/")).toBe(true)

    const badUrl = await buildPushNotificationPayload(richTarget, "user-1", undefined, {
      mediaSigningSecret: secret,
      publicUrl: "not a url",
      nowSec: 1_700_000_000,
    })
    expect(badUrl.rich?.senderAvatarUrl?.startsWith("/api/community/users/")).toBe(true)

    // Preview hidden or missing signing secret omits both signed media URLs.
    const hidden = await buildPushNotificationPayload(richTarget, "user-1", undefined, {
      mediaSigningSecret: secret,
      publicUrl: "https://alook.ai",
      hidePreview: true,
    })
    expect(hidden.rich?.senderAvatarUrl).toBeUndefined()
    expect(hidden.rich?.mediaThumbUrl).toBeUndefined()

    const unsigned = await buildPushNotificationPayload(richTarget, "user-1", undefined, {
      publicUrl: "https://alook.ai",
    })
    expect(unsigned.rich?.senderAvatarUrl).toBeUndefined()
    expect(unsigned.rich?.mediaThumbUrl).toBeUndefined()

    // Bot-scoped avatar URL is rejected fail-closed.
    const botLeakAttempt = await buildPushNotificationPayload(
      { ...richTarget, authorAvatarUrl: "/api/community/bots/bot_1/avatar?v=1" },
      "user-1",
      undefined,
      { mediaSigningSecret: secret, publicUrl: "https://alook.ai" },
    )
    expect(botLeakAttempt.rich?.senderAvatarUrl).toBeUndefined()

    // Owner-Auth stopgap disables canDirectReply without stripping other rich metadata.
    const directReplyDisabled = await buildPushNotificationPayload(richTarget, "user-1", undefined, {
      mediaSigningSecret: secret,
      publicUrl: "https://alook.ai",
      disableDirectReply: true,
    })
    expect(directReplyDisabled.rich?.canDirectReply).toBe(false)
    expect(directReplyDisabled.rich?.senderName).toBe("Alli")
  })
})
