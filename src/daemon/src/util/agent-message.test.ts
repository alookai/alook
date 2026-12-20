import { describe, expect, it } from "vitest";
import { formatAgentMessage, formatAgentMessages, formatMessageRef } from "./agent-message.js";
import type { Message } from "../server/contract.js";

describe("agentMessage", () => {
  it("formats msg_ref across channel, thread, DM, and DM thread refs", () => {
    expect(formatMessageRef("/Alook#5620/gus-infra", "#42")).toBe("/Alook#5620/gus-infra#42");
    expect(formatMessageRef("/Alook#5620/gus-issues/#332", "#1")).toBe("/Alook#5620/gus-issues/#332#1");
    expect(formatMessageRef("/.dm/gus#1813", "#26")).toBe("/.dm/gus#1813#26");
    expect(formatMessageRef("/.dm/gus#1813/#5", "#2")).toBe("/.dm/gus#1813/#5#2");
    expect(formatMessageRef("/Alook#5620/gus-infra", "42")).toBe("/Alook#5620/gus-infra#42");
  });

  it("merges channel and seq into msg_ref, converts replyTo.seq to replyTo.msg_ref, and converts time to local ISO", () => {
    const raw: Message = {
      seq: "#42",
      channel: "/Alook#5620/gus-infra",
      sender: "@gus#1813",
      content: {
        text: "ship it",
        replyTo: { seq: "#37", sender: "@Maia#6751" },
        attachments: [{ id: "att_1", filename: "spec.md", contentType: "text/plain", size: 128 }],
      },
      hint: "reply in thread /Alook#5620/gus-infra/#42",
      time: "2026-12-02T14:20:00.000Z",
    };

    const formatted = formatAgentMessage(raw);
    expect(formatted).toEqual({
      msg_ref: "/Alook#5620/gus-infra#42",
      sender: "@gus#1813",
      content: {
        text: "ship it",
        replyTo: { msg_ref: "/Alook#5620/gus-infra#37", sender: "@Maia#6751" },
        attachments: [{ id: "att_1", filename: "spec.md", contentType: "text/plain", size: 128 }],
      },
      hint: "reply in thread /Alook#5620/gus-infra/#42",
      time: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/),
    });
    expect("seq" in formatted).toBe(false);
    expect("channel" in formatted).toBe(false);
    expect("seq" in (formatted.content.replyTo ?? {})).toBe(false);
  });

  it("preserves extra fields on marked messages and formats thread/DM replyTo refs", () => {
    const marked = {
      seq: "#4",
      channel: "/Alook#5620/gus-issues/#332",
      sender: "@gus#1813",
      content: {
        text: "looks good",
        replyTo: { seq: "#1", sender: "@Maia#6751" },
      },
      note: "waiting on CI",
      updatedAt: "2026-12-02T14:00:00.000Z",
      otherBotMarks: [{ handle: "@Elwira#8700", note: "review", updatedAt: "2026-12-02T14:01:00.000Z" }],
      time: "2026-12-02T14:10:00.000Z",
    };

    const [formatted] = formatAgentMessages([marked]);
    expect(formatted).toMatchObject({
      msg_ref: "/Alook#5620/gus-issues/#332#4",
      sender: "@gus#1813",
      content: {
        text: "looks good",
        replyTo: { msg_ref: "/Alook#5620/gus-issues/#332#1", sender: "@Maia#6751" },
      },
      note: "waiting on CI",
      updatedAt: "2026-12-02T14:00:00.000Z",
      otherBotMarks: [{ handle: "@Elwira#8700", note: "review", updatedAt: "2026-12-02T14:01:00.000Z" }],
    });
    expect("seq" in formatted!).toBe(false);
    expect("channel" in formatted!).toBe(false);
  });

  it("preserves structured content.memoryUpdate payloads verbatim for bot history reads", () => {
    const memoryMsg: Message = {
      seq: "#42",
      channel: "/.dm/gus#1813",
      sender: "@Evan You#6524",
      content: {
        memoryUpdate: {
          occurredAt: "2026-12-20T07:38:00.000Z",
          memoryChanged: true,
          addedLines: 1,
          removedLines: 0,
          sections: [{ section: "Rules", changes: [{ op: "added", text: "- Verify before shipping." }] }],
        },
      },
      time: "2026-12-20T07:38:01.000Z",
    };

    const formatted = formatAgentMessage(memoryMsg);
    expect(formatted).toEqual({
      msg_ref: "/.dm/gus#1813#42",
      sender: "@Evan You#6524",
      content: memoryMsg.content,
      time: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/),
    });
  });
});
