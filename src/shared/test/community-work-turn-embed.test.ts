import { describe, expect, it } from "vitest";
import * as embed from "../src/community/work-turn-embed";
import * as workThreads from "../src/community/work-threads";
import * as sharedBarrel from "../src/index";

describe("community-work-turn-embed", () => {
  it("parses valid WorkTurnEmbed payloads with reasoning, text, tool_call blocks, and usage", () => {
    const payload = {
      kind: "work_turn",
      turnId: "turn_abc12345",
      runtime: "claude",
      model: "claude-sonnet-4-6",
      effort: "high",
      status: "completed",
      error: null,
      usage: {
        inputTokens: 1200,
        outputTokens: 450,
        cacheReadTokens: 300,
        contextTokens: 1650,
        contextWindow: 200000,
        contextPercent: 0.825,
      },
      blocks: [
        { kind: "reasoning", text: "Checking schema boundaries" },
        {
          kind: "tool_call",
          callId: "call-1",
          name: "edit_file",
          category: "edit",
          target: "src/shared/src/community/work-turn-embed.ts",
          diff: { added: 73, removed: 0, preview: "+export const WorkTurnEmbedSchema = ..." },
          outputPreview: "ok",
          status: "completed",
          durationMs: 42,
        },
        { kind: "text", text: "Extracted WorkTurnEmbedSchema." },
      ],
    } as const;

    expect(embed.WorkTurnEmbedSchema.parse(payload)).toEqual(payload);
  });

  it("rejects malformed WorkTurnEmbed payloads", () => {
    expect(embed.WorkTurnEmbedSchema.safeParse({ kind: "other" }).success).toBe(false);
    expect(
      embed.WorkTurnEmbedSchema.safeParse({
        kind: "work_turn",
        turnId: "turn-1",
        runtime: "claude",
        status: "running",
        blocks: [],
      }).success,
    ).toBe(false);
    expect(
      embed.WorkTurnEmbedSchema.safeParse({
        kind: "work_turn",
        turnId: "turn-1",
        runtime: "claude",
        status: "completed",
        blocks: [{ kind: "unknown", text: "nope" }],
      }).success,
    ).toBe(false);
  });

  it("re-exports identical schema references through work-threads and the shared barrel", () => {
    const schemaNames = [
      "WorkSessionUsageSchema",
      "WorkTurnTerminalStatusSchema",
      "WorkToolCategorySchema",
      "WorkToolStatusSchema",
      "WorkToolDiffSchema",
      "WorkReasoningBlockSchema",
      "WorkTextBlockSchema",
      "WorkToolCallBlockSchema",
      "WorkTurnBlockSchema",
      "WorkTurnEmbedSchema",
    ] as const;

    for (const name of schemaNames) {
      expect(workThreads[name]).toBe(embed[name]);
      expect(sharedBarrel[name]).toBe(embed[name]);
    }
  });

  it("validates SendWorkTurnSchema retryMessageId compatibility with empty content and send mode only", () => {
    expect(
      workThreads.SendWorkTurnSchema.parse({
        retryMessageId: "msg_user_1",
      }),
    ).toEqual({
      content: "",
      retryMessageId: "msg_user_1",
    });

    expect(
      workThreads.SendWorkTurnSchema.parse({
        content: "",
        mode: "send",
        retryMessageId: "  msg_user_2  ",
        turnId: "wt_retry_1234",
        localDispatched: true,
      }),
    ).toMatchObject({
      content: "",
      mode: "send",
      retryMessageId: "msg_user_2",
      turnId: "wt_retry_1234",
      localDispatched: true,
    });

    expect(
      workThreads.SendWorkTurnSchema.safeParse({
        content: "retry",
        mode: "steer",
        retryMessageId: "msg_user_1",
      }).success,
    ).toBe(false);

    expect(
      workThreads.SendWorkTurnSchema.safeParse({
        content: "retry",
        mode: "queue",
        retryMessageId: "msg_user_1",
      }).success,
    ).toBe(false);

    expect(
      workThreads.SendWorkTurnSchema.safeParse({
        content: "retry",
        retryMessageId: "   ",
      }).success,
    ).toBe(false);
  });
});
