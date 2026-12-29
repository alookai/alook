import { describe, expect, it } from "vitest";
import { buildCommunityNotificationCopy } from "../../src/lib/community-notification-copy";

const base = {
  authorName: " Alice ",
  content: "**Hello** [there](https://example.test)\nnext line",
  attachments: [],
};

describe("buildCommunityNotificationCopy", () => {
  it("uses sender plus preview for a DM", () => {
    expect(buildCommunityNotificationCopy({
      ...base,
      conversationKind: "dm",
    })).toEqual({
      title: "Alice",
      body: "Hello there next line",
    });
  });

  it.each([
    [
      "channel",
      {
        ...base,
        conversationKind: "channel" as const,
        serverName: "Studio",
        channelName: "general",
      },
      { title: "Studio · #general", body: "Alice: Hello there next line" },
    ],
    [
      "thread",
      {
        ...base,
        conversationKind: "thread" as const,
        serverName: "Studio",
        parentChannelName: "announcements",
        channelName: "Release notes",
      },
      {
        title: "Studio · #announcements · Release notes",
        body: "Alice: Hello there next line",
      },
    ],
  ])("uses conversation context for a %s", (_label, input, expected) => {
    expect(buildCommunityNotificationCopy(input)).toEqual(expected);
  });

  it("uses one fallback policy for missing names and attachments", () => {
    expect(buildCommunityNotificationCopy({
      conversationKind: "thread",
      authorName: " ",
      content: " ",
      attachments: [{ name: "notes.pdf", contentType: "application/pdf" }, { name: "photo.png", contentType: "IMAGE/PNG" }],
      serverName: null,
      channelName: null,
      parentChannelName: null,
    })).toEqual({
      title: "Server · #Channel · Thread",
      body: "Alook: Attachment: notes.pdf Photo: photo.png",
    });
  });

  it.each([
    [["video/mp4"], "Video"],
    [["audio/mpeg"], "Audio"],
    [["application/pdf"], "Attachment"],
    [[], "New message"],
  ] as const)("uses the shared attachment fallback for %j", (attachmentContentTypes, expected) => {
    expect(buildCommunityNotificationCopy({
      ...base,
      conversationKind: "dm",
      content: "",
      attachments: attachmentContentTypes.map(contentType => ({ name: "", contentType })),
    })).toEqual({
      title: "Alice",
      body: expected,
    });
  });

  it("caps the complete author-prefixed body without splitting surrogate pairs", () => {
    const copy = buildCommunityNotificationCopy({
      ...base,
      conversationKind: "channel",
      serverName: "Studio",
      channelName: "general",
      content: `${"x".repeat(118)}😀tail`,
    });
    expect(copy.body.startsWith("Alice: ")).toBe(true);
    expect(copy.body.length).toBeLessThanOrEqual(120);
    expect(copy.body).not.toContain("�");
    expect(copy.body.endsWith("…")).toBe(true);
  });

  it("strips mention discriminators in notification copy while keeping refs and plain numbers", () => {
    expect(buildCommunityNotificationCopy({
      ...base,
      conversationKind: "dm",
      content: "Hey @Alice#1234 and @Bob Smith#0042! Check /team#0042/design#7 and #1234",
    })).toEqual({
      title: "Alice",
      body: "Hey @Alice and @Bob Smith! Check /team#0042/design#7 and #1234",
    });
  });

  it("strips orphan preview markers, HTML comments, slide directives, and raw HTML tags", () => {
    const html = { id: "html1", name: "page.html", contentType: "text/html", sizeBytes: 50 };
    expect(buildCommunityNotificationCopy({
      ...base,
      conversationKind: "dm",
      content: "<!-- layout: cover --> <b>Hello</b><br/>world [alook-html-preview](missing) [alook-ui](missing)",
      attachments: [],
    })).toEqual({
      title: "Alice",
      body: "Hello world",
    });
    expect(buildCommunityNotificationCopy({
      ...base,
      conversationKind: "dm",
      content: "x[alook-html-preview](html1) and [alook-html-preview](html1 \"title\")",
      attachments: [html],
    }).body).not.toContain("alook-html-preview");
    expect(buildCommunityNotificationCopy({
      ...base,
      conversationKind: "dm",
      content: "[alook-html-preview](html1)",
      attachments: [html],
    })).toEqual({
      title: "Alice",
      body: "Web preview",
    });
  });

  it("strips control and bidi override chars and caps title at 80 graphemes without splitting ZWJ emoji", () => {
    const copy = buildCommunityNotificationCopy({
      conversationKind: "channel",
      authorName: "Al\u202Eice\n\x07",
      serverName: `${"👨‍👩‍👧‍👦".repeat(45)}\u202E`,
      channelName: `${"🇺🇸".repeat(45)}\nops`,
      content: `Hi\u202E\x00 ${"a".repeat(105)}👨‍👩‍👧‍👦tail`,
      attachments: [],
    });
    const titleGraphemes = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(copy.title)];
    expect(titleGraphemes.length).toBeLessThanOrEqual(80);
    expect(copy.title.endsWith("…")).toBe(true);
    expect(copy.title).not.toMatch(/[\x00-\x1f\x7f\u202A-\u202E\u2066-\u2069]/);
    expect(copy.body).not.toMatch(/[\x00-\x1f\x7f\u202A-\u202E\u2066-\u2069]/);
    expect(copy.body.startsWith("Alice: Hi ")).toBe(true);
    expect(copy.body.length).toBeLessThanOrEqual(120);
    expect(copy.body.endsWith("…")).toBe(true);
    expect(copy.body).not.toContain("👨‍👩‍👧‍👦");
    expect(copy.body).not.toContain("\u200D");
  });

  it("formats dm_thread titles cleanly without author-prefixing the body", () => {
    expect(buildCommunityNotificationCopy({
      ...base,
      conversationKind: "dm_thread",
      channelName: "Fix OAuth",
      content: "Ready now",
    })).toEqual({
      title: "Alice · Fix OAuth",
      body: "Ready now",
    });
    expect(buildCommunityNotificationCopy({
      ...base,
      conversationKind: "dm_thread",
      channelName: "New chat",
      content: "Ready now",
    })).toEqual({
      title: "Alice",
      body: "Ready now",
    });
  });
});
