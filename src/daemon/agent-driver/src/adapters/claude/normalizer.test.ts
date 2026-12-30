import { describe, it, expect } from "vitest";
import { ClaudeEventNormalizer } from "./normalizer.js";

const J = (o: unknown) => JSON.stringify(o);

describe("ClaudeEventNormalizer.normalizeLine", () => {
  it("returns nothing for non-JSON lines", () => {
    expect(new ClaudeEventNormalizer().normalizeLine("not json")).toEqual([]);
  });

  it("system/init → session_init and records the session id", () => {
    const n = new ClaudeEventNormalizer();
    const out = n.normalizeLine(J({ type: "system", subtype: "init", session_id: "s1" }));
    expect(out).toEqual([{ kind: "session_init", sessionId: "s1" }]);
    expect(n.currentSessionId).toBe("s1");
  });

  it("combines assistant text blocks into one completed message", () => {
    const out = new ClaudeEventNormalizer().normalizeLine(
      J({ type: "assistant", message: { content: [
        { type: "text", text: "hi " },
        { type: "text", text: "there" },
      ] } }),
    );
    expect(out).toEqual([{ kind: "assistant_message_completed", text: "hi there" }]);
  });

  it("assistant thinking + tool_use blocks", () => {
    const out = new ClaudeEventNormalizer().normalizeLine(
      J({
        type: "assistant",
        message: {
          content: [
            { type: "thinking", thinking: "hmm" },
            { type: "tool_use", name: "Bash", input: { cmd: "ls" } },
          ],
        },
      }),
    );
    expect(out).toEqual([
      { kind: "assistant_reasoning_completed", text: "hmm" },
      { kind: "tool_call", name: "Bash", input: { cmd: "ls" } },
    ]);
  });

  it("user tool_result → tool_output", () => {
    const out = new ClaudeEventNormalizer().normalizeLine(
      J({ type: "user", message: { content: [{ type: "tool_result", content: "done" }] } }),
    );
    expect(out).toEqual([{ kind: "tool_output", name: "", outcome: "success", output: "done" }]);
  });

  it("compaction lifecycle", () => {
    const n = new ClaudeEventNormalizer();
    expect(n.normalizeLine(J({ type: "system", subtype: "status", status: "compacting" }))).toEqual([
      { kind: "compaction_started" },
    ]);
    expect(n.normalizeLine(J({ type: "system", subtype: "compact_boundary" }))).toEqual([
      { kind: "compaction_finished" },
    ]);
  });

  it("result → telemetry + turn_end", () => {
    const n = new ClaudeEventNormalizer();
    const line = J({ type: "result", subtype: "success", session_id: "s1", user_message_uuid: "root-1", usage: { input_tokens: 3, output_tokens: 5 } });
    const out = n.normalizeLine(line);
    const kinds = out.map((e) => e.kind);
    expect(kinds).toContain("turn_end");
    expect(kinds).toContain("telemetry");
    expect(out).toContainEqual({ kind: "turn_end", sessionId: "s1", turnOwner: "claude:root-1" , outcome: "success" });
    expect(out).toContainEqual({
      kind: "telemetry",
      name: "token_usage",
      source: "claude_result_usage",
      usage: {
        input: 3,
        output: 5,
        cache: null,
      },
    });
    expect(n.normalizeLine(line).filter((event) => event.kind === "telemetry")).toEqual([]);
    n.beginTurn();
    expect(n.normalizeLine(line).filter((event) => event.kind === "telemetry")).toHaveLength(1);
  });

  it("projects launch-scoped cumulative modelUsage high-water deltas across logical turns", () => {
    const n = new ClaudeEventNormalizer();
    const first = J({
      type: "result",
      subtype: "success",
      session_id: "s1",
      user_message_uuid: "root-1",
      total_cost_usd: 1,
      usage: { input_tokens: 1, output_tokens: 1 },
      modelUsage: {
        opus: {
          inputTokens: 10,
          outputTokens: 2,
          cacheReadInputTokens: 30,
          cacheCreationInputTokens: 8,
          costUSD: 1,
        },
      },
    });
    expect(n.normalizeLine(first)).toContainEqual({
      kind: "telemetry",
      name: "token_usage",
      source: "claude_result_model_usage",
      usage: { input: 10, output: 2, cache: 38, cacheRead: 30, cacheWrite: 8 },
      byModel: [{ model: "opus", usage: { input: 10, output: 2, cache: 38, cacheRead: 30, cacheWrite: 8 } }],
    });

    n.beginTurn();
    const second = J({
      type: "result",
      subtype: "success",
      session_id: "s1",
      user_message_uuid: "root-2",
      total_cost_usd: 1.7,
      usage: { input_tokens: 2, output_tokens: 2 },
      modelUsage: {
        opus: {
          inputTokens: 14,
          outputTokens: 5,
          cacheReadInputTokens: 50,
          cacheCreationInputTokens: 9,
          costUSD: 1.5,
        },
        sonnet: {
          inputTokens: 2,
          outputTokens: 1,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 3,
          costUSD: 0.2,
        },
      },
    });
    expect(n.normalizeLine(second)).toContainEqual({
      kind: "telemetry",
      name: "token_usage",
      source: "claude_result_model_usage",
      usage: { input: 6, output: 4, cache: 24, cacheRead: 20, cacheWrite: 4 },
      byModel: [
        { model: "opus", usage: { input: 4, output: 3, cache: 21, cacheRead: 20, cacheWrite: 1 } },
        { model: "sonnet", usage: { input: 2, output: 1, cache: 3, cacheRead: 0, cacheWrite: 3 } },
      ],
    });
    expect(n.normalizeLine(second).filter((event) => event.kind === "telemetry")).toEqual([]);

    n.beginTurn();
    const unchanged = JSON.parse(second);
    unchanged.user_message_uuid = "root-3";
    expect(n.normalizeLine(J(unchanged)).filter((event) => event.kind === "telemetry")).toEqual([]);
  });

  it("fails cumulative modelUsage closed after session, model-set, component, or cost corruption", () => {
    const snapshot = (overrides: Record<string, unknown> = {}) => ({
      type: "result",
      subtype: "success",
      session_id: "s1",
      user_message_uuid: "root-1",
      total_cost_usd: 1,
      modelUsage: {
        opus: {
          inputTokens: 10,
          outputTokens: 2,
          cacheReadInputTokens: 30,
          cacheCreationInputTokens: 8,
          costUSD: 1,
        },
      },
      ...overrides,
    });
    const telemetry = (normalizer: ClaudeEventNormalizer, event: unknown) => normalizer
      .normalizeLine(J(event))
      .filter((item) => item.kind === "telemetry");

    const changedSession = new ClaudeEventNormalizer();
    expect(telemetry(changedSession, snapshot())).toHaveLength(1);
    changedSession.beginTurn();
    expect(telemetry(changedSession, snapshot({ session_id: "s2", user_message_uuid: "root-2" }))).toEqual([]);
    changedSession.beginTurn();
    expect(telemetry(changedSession, snapshot({ user_message_uuid: "root-3", usage: { input_tokens: 999 } }))).toEqual([]);

    const droppedModel = new ClaudeEventNormalizer();
    const withSecondModel = snapshot({
      total_cost_usd: 1.5,
      modelUsage: {
        ...snapshot().modelUsage,
        sonnet: {
          inputTokens: 1,
          outputTokens: 1,
          cacheReadInputTokens: 1,
          cacheCreationInputTokens: 1,
          costUSD: 0.5,
        },
      },
    });
    expect(telemetry(droppedModel, withSecondModel)).toHaveLength(1);
    droppedModel.beginTurn();
    expect(telemetry(droppedModel, snapshot({ user_message_uuid: "root-2" }))).toEqual([]);
    droppedModel.beginTurn();
    expect(telemetry(droppedModel, snapshot({
      user_message_uuid: "root-3",
      total_cost_usd: 1.7,
      modelUsage: {
        opus: {
          inputTokens: 12,
          outputTokens: 3,
          cacheReadInputTokens: 31,
          cacheCreationInputTokens: 9,
          costUSD: 1.1,
        },
        sonnet: {
          inputTokens: 2,
          outputTokens: 2,
          cacheReadInputTokens: 2,
          cacheCreationInputTokens: 2,
          costUSD: 0.6,
        },
      },
    }))).toContainEqual({
      kind: "telemetry",
      name: "token_usage",
      source: "claude_result_model_usage",
      usage: { input: 3, output: 2, cache: 4, cacheRead: 2, cacheWrite: 2 },
      byModel: [
        { model: "opus", usage: { input: 2, output: 1, cache: 2, cacheRead: 1, cacheWrite: 1 } },
        { model: "sonnet", usage: { input: 1, output: 1, cache: 2, cacheRead: 1, cacheWrite: 1 } },
      ],
    });

    const regressed = new ClaudeEventNormalizer();
    expect(telemetry(regressed, snapshot())).toHaveLength(1);
    regressed.beginTurn();
    expect(telemetry(regressed, snapshot({
      user_message_uuid: "root-2",
      total_cost_usd: 0.9,
      modelUsage: {
        opus: {
          ...snapshot().modelUsage.opus,
          inputTokens: 9,
          costUSD: 0.9,
        },
      },
    }))).toEqual([]);
    regressed.beginTurn();
    expect(telemetry(regressed, snapshot({
      user_message_uuid: "root-3",
      total_cost_usd: 1.2,
      modelUsage: {
        opus: {
          inputTokens: 15,
          outputTokens: 3,
          cacheReadInputTokens: 30,
          cacheCreationInputTokens: 8,
          costUSD: 1.2,
        },
      },
    }))).toContainEqual({
      kind: "telemetry",
      name: "token_usage",
      source: "claude_result_model_usage",
      usage: { input: 5, output: 1, cache: 0, cacheRead: 0, cacheWrite: 0 },
      byModel: [{ model: "opus", usage: { input: 5, output: 1, cache: 0, cacheRead: 0, cacheWrite: 0 } }],
    });

    const mismatchedCost = new ClaudeEventNormalizer();
    expect(telemetry(mismatchedCost, snapshot({ total_cost_usd: 2 }))).toEqual([]);

    const malformedThenValid = new ClaudeEventNormalizer();
    expect(telemetry(malformedThenValid, snapshot({
      usage: { input_tokens: 999, output_tokens: 999 },
      modelUsage: { opus: { ...snapshot().modelUsage.opus, inputTokens: "bad" } },
    }))).toEqual([]);
    malformedThenValid.beginTurn();
    expect(telemetry(malformedThenValid, snapshot({ user_message_uuid: "root-2" }))).toContainEqual({
      kind: "telemetry",
      name: "token_usage",
      source: "claude_result_model_usage",
      usage: { input: 10, output: 2, cache: 38, cacheRead: 30, cacheWrite: 8 },
      byModel: [{ model: "opus", usage: { input: 10, output: 2, cache: 38, cacheRead: 30, cacheWrite: 8 } }],
    });

    const legacyThenCumulative = new ClaudeEventNormalizer();
    expect(telemetry(legacyThenCumulative, {
      type: "result",
      subtype: "success",
      session_id: "s1",
      user_message_uuid: "legacy-1",
      usage: { input_tokens: 3, output_tokens: 2 },
    })).toHaveLength(1);
    legacyThenCumulative.beginTurn();
    expect(telemetry(legacyThenCumulative, snapshot({ user_message_uuid: "root-2" }))).toEqual([]);
  });

  it("covers malformed cumulative snapshots and cumulative-to-legacy mode changes", () => {
    const model = (overrides: Record<string, unknown> = {}) => ({
      inputTokens: 10,
      outputTokens: 2,
      cacheReadInputTokens: 30,
      cacheCreationInputTokens: 8,
      costUSD: 1,
      ...overrides,
    });
    const result = (overrides: Record<string, unknown> = {}) => ({
      type: "result",
      subtype: "success",
      session_id: "s1",
      user_message_uuid: "root-1",
      total_cost_usd: 1,
      modelUsage: { opus: model() },
      ...overrides,
    });
    const telemetry = (normalizer: ClaudeEventNormalizer, event: unknown) => normalizer
      .normalizeLine(J(event))
      .filter((item) => item.kind === "telemetry");

    for (const malformed of [
      result({ modelUsage: null }),
      result({ modelUsage: {} }),
      result({ modelUsage: { " ": model() } }),
    ]) {
      expect(telemetry(new ClaudeEventNormalizer(), malformed)).toEqual([]);
    }

    const malformedCrossSession = new ClaudeEventNormalizer();
    expect(telemetry(malformedCrossSession, result({
      modelUsage: { opus: model({ inputTokens: "bad" }) },
    }))).toEqual([]);
    malformedCrossSession.beginTurn();
    expect(telemetry(malformedCrossSession, result({
      session_id: "s2",
      user_message_uuid: "root-2",
    }))).toEqual([]);

    const countOverflow = new ClaudeEventNormalizer();
    expect(telemetry(countOverflow, result({
      total_cost_usd: 0,
      modelUsage: {
        opus: model({ inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0 }),
        sonnet: model({ inputTokens: 1, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0 }),
      },
    }))).toEqual([]);

    const costOverflow = new ClaudeEventNormalizer();
    expect(telemetry(costOverflow, result({
      total_cost_usd: undefined,
      modelUsage: {
        opus: model({ inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: Number.MAX_VALUE }),
        sonnet: model({ inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: Number.MAX_VALUE }),
      },
    }))).toEqual([]);

    const costRegression = new ClaudeEventNormalizer();
    expect(telemetry(costRegression, result())).toHaveLength(1);
    costRegression.beginTurn();
    expect(telemetry(costRegression, result({
      user_message_uuid: "root-2",
      total_cost_usd: 0.9,
      modelUsage: { opus: model({ costUSD: 0.9 }) },
    }))).toEqual([]);

    const cumulativeThenLegacy = new ClaudeEventNormalizer();
    expect(telemetry(cumulativeThenLegacy, result())).toHaveLength(1);
    cumulativeThenLegacy.beginTurn();
    expect(telemetry(cumulativeThenLegacy, {
      type: "result",
      subtype: "success",
      session_id: "s1",
      user_message_uuid: "root-2",
      usage: { input_tokens: 999, output_tokens: 999 },
    })).toEqual([]);
    cumulativeThenLegacy.beginTurn();
    expect(telemetry(cumulativeThenLegacy, result({ user_message_uuid: "root-3" }))).toEqual([]);
  });

  it("does not emit usage without a backend session identity", () => {
    const out = new ClaudeEventNormalizer().normalizeLine(
      J({ type: "result", subtype: "success", usage: { input_tokens: 3, output_tokens: 5 } }),
    );
    expect(out).toEqual([{ kind: "turn_end", sessionId: undefined , outcome: "success" }]);
  });

  it("uses request_id and the invocation fallback when root request identity is absent", () => {
    const n = new ClaudeEventNormalizer();
    const withRequestId = J({
      type: "result",
      subtype: "success",
      session_id: "s1",
      request_id: "request-1",
      usage: { input_tokens: 2, output_tokens: 1 },
    });
    expect(n.normalizeLine(withRequestId).filter((event) => event.kind === "telemetry")).toHaveLength(1);
    expect(n.normalizeLine(withRequestId).filter((event) => event.kind === "telemetry")).toEqual([]);

    n.beginTurn();
    const withoutRequestId = J({
      type: "result",
      subtype: "success",
      session_id: "s1",
      usage: { input_tokens: 3, output_tokens: 2 },
    });
    expect(n.normalizeLine(withoutRequestId).filter((event) => event.kind === "telemetry")).toHaveLength(1);
    expect(n.normalizeLine(withoutRequestId).filter((event) => event.kind === "telemetry")).toEqual([]);
  });

  it("result with is_error → error + turn_end", () => {
    const out = new ClaudeEventNormalizer().normalizeLine(
      J({ type: "result", is_error: true, result: "boom", session_id: "s1" }),
    );
    expect(out).toContainEqual({
      kind: "error",
      code: "claude.result_error",
      message: "boom",
    });
    expect(out.some((e) => e.kind === "turn_end")).toBe(true);
  });

  it.each([
    ["error_max_turns", "claude.error_max_turns"],
    ["error_during_execution", "claude.error_during_execution"],
    ["error_max_budget_usd", "claude.error_max_budget_usd"],
    ["error_max_structured_output_retries", "claude.error_max_structured_output_retries"],
    ["secret/provider/value", "claude.result_error"],
  ])("maps Claude result subtype %s to %s", (subtype, code) => {
    expect(new ClaudeEventNormalizer().normalizeLine(J({
      type: "result",
      subtype,
      is_error: true,
      result: "provider failed",
      session_id: "s1",
    }))).toContainEqual({
      kind: "error",
      code,
      message: "provider failed",
    });
  });

  it("classifies assistant API 429 rate limits and 529 overloads while preserving generic claude.api_error", () => {
    expect(new ClaudeEventNormalizer().normalizeLine(J({
      type: "assistant",
      message: { content: [{ type: "text", text: "API Error: 429 rate limited" }] },
    }))).toEqual([{
      kind: "error",
      code: "claude.rate_limited",
      message: "API Error: 429 rate limited",
      retryable: true,
    }]);

    expect(new ClaudeEventNormalizer().normalizeLine(J({
      type: "assistant",
      message: { content: [{ type: "text", text: "API Error: 529 overloaded_error" }] },
    }))).toEqual([{
      kind: "error",
      code: "claude.server_overloaded",
      message: "API Error: 529 overloaded_error",
      retryable: true,
    }]);

    expect(new ClaudeEventNormalizer().normalizeLine(J({
      type: "assistant",
      message: { content: [{ type: "text", text: "API Error: 500 Internal Server Error" }] },
    }))).toEqual([{
      kind: "error",
      code: "claude.api_error",
      message: "API Error: 500 Internal Server Error",
    }]);
  });

  it("errored result emits `error` BEFORE the trailing `turn_end` (the ordering B1's errored-turn marker relies on)", () => {
    // managerRuntime buffers the `error`'s message on the way past, then reads
    // it out when the trailing `turn_end` arrives to stamp `endReason:"errored"`.
    // That handoff only works if error precedes turn_end in the SAME batch.
    // The resulting turn_end must therefore carry the preceding runtime error.
    const out = new ClaudeEventNormalizer().normalizeLine(
      J({ type: "result", is_error: true, result: "boom", session_id: "s1" }),
    );
    const kinds = out.map((e) => e.kind);
    expect(kinds.indexOf("error")).toBeGreaterThanOrEqual(0);
    expect(kinds.indexOf("error")).toBeLessThan(kinds.indexOf("turn_end"));
  });

  it("binds terminals to provider user-message UUIDs rather than payload content", () => {
    const n = new ClaudeEventNormalizer();
    const first = J({ type: "result", subtype: "success", session_id: "s1", user_message_uuid: "first" });
    const second = J({ type: "result", subtype: "success", session_id: "s1", user_message_uuid: "second" });
    expect(n.normalizeLine(first)).toEqual([{ kind: "turn_end", sessionId: "s1", turnOwner: "claude:first" , outcome: "success" }]);
    expect(n.normalizeLine(second)).toEqual([{ kind: "turn_end", sessionId: "s1", turnOwner: "claude:second" , outcome: "success" }]);
  });

  it("keeps normal assistant messages with a real model intact", () => {
    const n = new ClaudeEventNormalizer();
    const out = n.normalizeLine(J({
      type: "assistant",
      message: {
        id: "msg_real_1",
        model: "claude-sonnet-4-6",
        content: [
          { type: "thinking", thinking: "plan" },
          { type: "text", text: "Hello from Claude" },
        ],
      },
    }));
    expect(out).toEqual([
      { kind: "model_observed", observation: { model: "claude-sonnet-4-6", source: "response", responseId: "msg_real_1" } },
      { kind: "assistant_reasoning_completed", text: "plan" },
      { kind: "assistant_message_completed", text: "Hello from Claude" },
    ]);
  });

  it("suppresses top-level <synthetic> assistant error frames and classifies auth error via result", () => {
    const n = new ClaudeEventNormalizer();
    const rawError = "Not logged in · Please run /login";
    expect(n.normalizeLine(J({
      type: "assistant",
      message: {
        id: "msg_synth_1",
        model: "<synthetic>",
        content: [
          { type: "thinking", thinking: "synthetic thought" },
          { type: "text", text: rawError },
        ],
      },
    }))).toEqual([]);

    const resultOut = n.normalizeLine(J({
      type: "result",
      subtype: "success",
      is_error: true,
      result: rawError,
      session_id: "s1",
    }));
    expect(resultOut).toEqual([
      { kind: "error", code: "claude.unauthorized", message: rawError, category: "authentication", retryable: false },
      { kind: "turn_end", sessionId: "s1", outcome: "failed" },
    ]);
  });

  it("falls back to captured <synthetic> assistant text when result is_error omits result text", () => {
    const n = new ClaudeEventNormalizer();
    const rawError = "Invalid API key · Fix external API key";
    expect(n.normalizeLine(J({
      type: "assistant",
      message: {
        id: "msg_synth_2",
        model: "<synthetic>",
        content: [{ type: "text", text: rawError }],
      },
    }))).toEqual([]);

    const resultOut = n.normalizeLine(J({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      result: "",
      session_id: "s1",
    }));
    expect(resultOut).toEqual([
      { kind: "error", code: "claude.unauthorized", message: rawError, category: "authentication", retryable: false },
      { kind: "turn_end", sessionId: "s1", outcome: "failed" },
    ]);

    n.beginTurn();
    const nextResult = n.normalizeLine(J({
      type: "result",
      is_error: true,
      session_id: "s1",
    }));
    expect(nextResult).toEqual([
      { kind: "error", code: "claude.result_error", message: "Claude runtime error" },
      { kind: "turn_end", sessionId: "s1", outcome: "failed" },
    ]);
  });

  it("suppresses <synthetic> stream_event deltas and child parent_tool_use_id assistant frames", () => {
    const n = new ClaudeEventNormalizer();
    expect(n.normalizeLine(J({
      type: "stream_event",
      event: { type: "message_start", message: { model: "<synthetic>" } },
    }))).toEqual([]);
    expect(n.normalizeLine(J({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "Synthetic stream error" } },
    }))).toEqual([]);
    expect(n.normalizeLine(J({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Synthetic thought" } },
    }))).toEqual([]);
    expect(n.normalizeLine(J({
      type: "stream_event",
      event: { type: "message_stop" },
    }))).toEqual([]);

    expect(n.normalizeLine(J({
      type: "stream_event",
      event: { type: "message_start", message: { model: "claude-sonnet-4-6" } },
    }))).toEqual([]);
    expect(n.normalizeLine(J({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "Real delta" } },
    }))).toEqual([{ kind: "assistant_message_delta", text: "Real delta" }]);

    expect(n.normalizeLine(J({
      type: "assistant",
      parent_tool_use_id: "call_sub_1",
      message: {
        model: "<synthetic>",
        content: [
          { type: "thinking", thinking: "child synthetic" },
          { type: "text", text: "Not logged in · Please run /login" },
        ],
      },
    }))).toEqual([]);

    expect(n.normalizeLine(J({
      type: "assistant",
      parent_tool_use_id: "call_sub_1",
      message: {
        model: "claude-sonnet-4-6",
        content: [{ type: "text", text: "Child real reply" }],
      },
    }))).toEqual([
      {
        kind: "model_observed",
        observation: { model: "claude-sonnet-4-6", source: "response" },
        attribution: { scope: "child", parentCallId: "call_sub_1" },
      },
      {
        kind: "assistant_message_completed",
        text: "Child real reply",
        attribution: { scope: "child", parentCallId: "call_sub_1" },
      },
    ]);
  });

  it("emits root context_usage from assistant usage + result contextWindow while ignoring child subagents and resetting on session switch", () => {
    const n = new ClaudeEventNormalizer();
    // Subagent usage must never emit root context_usage
    expect(n.normalizeLine(J({
      type: "assistant",
      session_id: "sess-1",
      parent_tool_use_id: "call_sub",
      message: {
        id: "msg-sub",
        model: "claude-opus-4-6",
        usage: { input_tokens: 99_000, cache_read_input_tokens: 1_000 },
        content: [{ type: "text", text: "child" }],
      },
    })).filter((e) => e.kind === "telemetry")).toEqual([]);

    // Turn 1 assistant: input + cache_read + cache_creation (limit not yet known)
    const turn1 = n.normalizeLine(J({
      type: "assistant",
      session_id: "sess-1",
      message: {
        id: "msg-1",
        model: "claude-opus-4-6",
        usage: { input_tokens: 120, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 2_000 },
        content: [{ type: "text", text: "hi" }],
      },
    }));
    expect(turn1.filter((e) => e.kind === "telemetry")).toEqual([{
      kind: "telemetry",
      name: "context_usage",
      source: "claude.assistant_usage",
      used: 42_120,
    }]);

    // Same message id repeated chunk does not re-emit duplicate context_usage
    expect(n.normalizeLine(J({
      type: "assistant",
      session_id: "sess-1",
      message: {
        id: "msg-1",
        model: "claude-opus-4-6",
        usage: { input_tokens: 120, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 2_000 },
        content: [{ type: "text", text: "hi" }],
      },
    })).filter((e) => e.kind === "telemetry")).toEqual([]);

    // Result supplies modelUsage.contextWindow -> backfills limit immediately
    const res1 = n.normalizeLine(J({
      type: "result",
      subtype: "success",
      session_id: "sess-1",
      modelUsage: {
        "claude-opus-4-6": {
          inputTokens: 120,
          outputTokens: 50,
          cacheReadInputTokens: 40_000,
          cacheCreationInputTokens: 2_000,
          costUSD: 0.05,
          contextWindow: 200_000,
        },
      },
    }));
    expect(res1).toContainEqual({
      kind: "telemetry",
      name: "context_usage",
      source: "claude.result_context_window",
      used: 42_120,
      limit: 200_000,
    });

    // Turn 2 assistant carries known limit forward
    n.beginTurn();
    const turn2 = n.normalizeLine(J({
      type: "assistant",
      session_id: "sess-1",
      message: {
        id: "msg-2",
        model: "claude-opus-4-6",
        usage: { input_tokens: 200, cache_read_input_tokens: 55_000, cache_creation_input_tokens: 0 },
        content: [{ type: "text", text: "next" }],
      },
    }));
    expect(turn2.filter((e) => e.kind === "telemetry")).toEqual([{
      kind: "telemetry",
      name: "context_usage",
      source: "claude.assistant_usage",
      used: 55_200,
      limit: 200_000,
    }]);

    // Session switch resets cached contextWindow; bracket-suffixed main model beats earlier subagent entry
    n.beginTurn();
    const turn3 = n.normalizeLine(J({
      type: "assistant",
      session_id: "sess-2",
      message: {
        id: "msg-3",
        model: "claude-sonnet-4-6",
        usage: { input_tokens: 500 },
        content: [{ type: "text", text: "fresh" }],
      },
    }));
    expect(turn3.filter((e) => e.kind === "telemetry")).toEqual([{
      kind: "telemetry",
      name: "context_usage",
      source: "claude.assistant_usage",
      used: 500,
    }]);
    const res3 = n.normalizeLine(J({
      type: "result",
      subtype: "success",
      session_id: "sess-2",
      modelUsage: {
        "claude-haiku-4-5": {
          inputTokens: 50,
          outputTokens: 10,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          costUSD: 0.001,
          contextWindow: 100_000,
        },
        "claude-sonnet-4-6[1m]": {
          inputTokens: 500,
          outputTokens: 20,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          costUSD: 0.01,
          contextWindow: 1_000_000,
        },
      },
    }));
    expect(res3).toContainEqual({
      kind: "telemetry",
      name: "context_usage",
      source: "claude.result_context_window",
      used: 500,
      limit: 1_000_000,
    });

    // Mid-session model switch clears stale limit and never leaks another model's contextWindow
    n.beginTurn();
    const turn4 = n.normalizeLine(J({
      type: "assistant",
      session_id: "sess-2",
      message: {
        id: "msg-4",
        model: "claude-opus-4-6",
        usage: { input_tokens: 800 },
        content: [{ type: "text", text: "switched" }],
      },
    }));
    expect(turn4.filter((e) => e.kind === "telemetry")).toEqual([{
      kind: "telemetry",
      name: "context_usage",
      source: "claude.assistant_usage",
      used: 800,
    }]);
    const res4 = n.normalizeLine(J({
      type: "result",
      subtype: "success",
      session_id: "sess-2",
      modelUsage: {
        "claude-haiku-4-5": {
          inputTokens: 50,
          outputTokens: 10,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          costUSD: 0.001,
          contextWindow: 100_000,
        },
      },
    }));
    expect(res4.filter((e) => e.kind === "telemetry" && e.name === "context_usage")).toEqual([]);
  });
});
