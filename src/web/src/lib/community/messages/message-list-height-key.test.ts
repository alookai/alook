import { describe, expect, it } from "vitest"
import type { RenderMsg } from "@/lib/community/models/message"
import { summarizeMessageAttachments } from "./message-list-height-key"

describe("summarizeMessageAttachments for workTurn", () => {
  it("counts inline [alook-html-preview] attachments referenced in workTurn prose blocks", () => {
    const message = {
      id: "m-wt-html",
      content: "",
      grouped: false,
      attachments: [
        {
          id: "att-html-1",
          kind: "file",
          name: "demo.html",
          contentType: "text/html",
          sizeBytes: 512,
          url: "/api/community/channels/wt-1/attachments/att-html-1",
        },
        {
          id: "att-txt-2",
          kind: "file",
          name: "report.txt",
          contentType: "text/plain",
          sizeBytes: 64,
          url: "/api/community/channels/wt-1/attachments/att-txt-2",
        },
      ],
      workTurn: {
        kind: "work_turn",
        turnId: "turn-1",
        runtime: "claude",
        status: "completed",
        blocks: [
          { kind: "tool_call", callId: "c1", name: "Bash", category: "command", target: "upload demo.html", status: "completed" },
          { kind: "text", text: "## Preview\n[alook-html-preview](att-html-1)" },
          { kind: "tool_call", callId: "c2", name: "Bash", category: "command", target: "verify", status: "completed" },
          { kind: "text", text: "Done." },
        ],
      },
    } as RenderMsg

    expect(summarizeMessageAttachments(message)).toEqual({
      imageCount: 0,
      firstImageWidth: undefined,
      firstImageHeight: undefined,
      fileCount: 1,
      htmlPreviewCount: 1,
      genUiPreviewCount: 0,
    })
  })

  it("counts inline [alook-ui] attachments separately from htmlPreviewCount and raw files", () => {
    const message = {
      id: "m-genui-1",
      content: "Pick an option:\n\n[alook-ui](att-ui-1)",
      grouped: false,
      attachments: [
        {
          id: "att-ui-1",
          kind: "file",
          name: "picker.jsx",
          contentType: "text/jsx",
          sizeBytes: 320,
          url: "/api/community/channels/c1/attachments/att-ui-1",
        },
        {
          id: "att-doc-2",
          kind: "file",
          name: "notes.txt",
          contentType: "text/plain",
          sizeBytes: 120,
          url: "/api/community/channels/c1/attachments/att-doc-2",
        },
      ],
    } as RenderMsg

    expect(summarizeMessageAttachments(message)).toEqual({
      imageCount: 0,
      firstImageWidth: undefined,
      firstImageHeight: undefined,
      fileCount: 1,
      htmlPreviewCount: 0,
      genUiPreviewCount: 1,
    })
  })
})
