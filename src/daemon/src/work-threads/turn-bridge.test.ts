import { describe, expect, it } from "vitest";
import {
  WORK_STREAM_PATCH_MAX_BYTES,
  WORK_TURN_EMBED_MAX_BYTES,
  WorkUplinkFrameSchema,
  applyWorkStreamPatch,
  isSilentCompletedWorkTurn,
  type WorkTurnBlock,
  type WorkUplinkFrame,
} from "@alook/shared/community-cli-contract";
import { extractToolTarget } from "./tool-normalizer.js";
import { TurnStreamBridge } from "./turn-bridge.js";
import { SubagentTracker, accumulateWorkUsage } from "./turn-telemetry.js";

describe("TurnStreamBridge & semantic tool normalization", () => {
  it("emits first delta at 0ms, coalesces follow-ups, normalizes tools in-place, and round-trips through applyWorkStreamPatch", async () => {
    let clock = 1_000;
    const frames: WorkUplinkFrame[] = [];
    const bridge = new TurnStreamBridge({
      channelId: "ch_1",
      turnId: "turn_1",
      runtime: "claude",
      cwd: "/repo",
      emitStream: (f) => frames.push(f),
      flushIntervalMs: 30,
      now: () => clock,
    });

    bridge.onReasoningDelta("Checking ");
    // First byte emits immediately at 0ms!
    expect(frames).toHaveLength(1);
    bridge.onReasoningDelta("tests");
    // Second delta is buffered until flush or block transition.
    expect(frames).toHaveLength(1);

    bridge.onToolStarted({
      callId: "call_1",
      name: "Edit",
      input: {
        file_path: "/repo/src/app.ts",
        old_string: "const a = 1;\n",
        new_string: "const a = 2;\nconst b = 3;\n",
      },
    });
    clock = 1_250;
    bridge.onToolFinished({
      callId: "call_1",
      name: "",
      outcome: "success",
      output: [{ type: "text", text: "Updated src/app.ts" }],
    });

    bridge.onMessageDelta("Done.");
    bridge.onReasoningCompleted("Checking tests");
    bridge.onMessageCompleted("Done.");

    const done = bridge.buildDoneFrame({
      status: "completed",
      resolvedModel: "claude-sonnet-4-6",
      resolvedEffort: "medium",
      gitBranch: "main",
      externalSessionId: "sess_1",
    });

    for (const f of frames) expect(WorkUplinkFrameSchema.safeParse(f).success).toBe(true);
    expect(WorkUplinkFrameSchema.safeParse(done).success).toBe(true);

    // Replaying all stream patches reconstructs the exact final blocks.
    let replayed: WorkTurnBlock[] = [];
    for (const f of frames) {
      if (f.type === "work:stream") replayed = applyWorkStreamPatch(replayed, f.patch);
    }
    expect(replayed).toEqual(done.blocks);
    expect(done.finalText).toBe("Done.");
    expect(done.blocks).toEqual([
      { kind: "reasoning", text: "Checking tests" },
      {
        kind: "tool_call",
        callId: "call_1",
        name: "Edit",
        category: "edit",
        target: "src/app.ts",
        status: "completed",
        durationMs: 250,
      },
      { kind: "text", text: "Done." },
    ]);

    // Tool upsert reused exact same blockIndex (1) for running -> completed.
    const toolPatches = frames.filter((f) => f.type === "work:stream" && f.patch.op === "tool_upsert");
    expect(toolPatches).toHaveLength(2);
    expect(toolPatches.map((f) => (f.type === "work:stream" ? f.patch.blockIndex : -1))).toEqual([1, 1]);
  });

  it("caps diff preview <=2KiB, outputPreview <=4KiB, and total turn payload <=64KiB while preserving final text", () => {
    const frames: WorkUplinkFrame[] = [];
    const bridge = new TurnStreamBridge({
      channelId: "ch_cap",
      turnId: "turn_cap",
      runtime: "codex-app",
      cwd: "/repo",
      emitStream: (f) => frames.push(f),
      flushIntervalMs: 0,
    });

    for (let i = 0; i < 25; i += 1) {
      bridge.onToolStarted({
        callId: `c_${i}`,
        name: "apply_patch",
        input: `*** Update File: /repo/src/f${i}.ts\n+${"x".repeat(8_000)}\n-${"y".repeat(8_000)}`,
      });
      bridge.onToolFinished({
        callId: `c_${i}`,
        name: "apply_patch",
        outcome: "success",
        output: { stdout: "ok\n" + "z".repeat(12_000) },
      });
    }
    bridge.onMessageCompleted("Final answer kept intact.");

    const firstTool = frames.find((f) => f.type === "work:stream" && f.patch.op === "tool_upsert" && f.patch.block.status === "completed");
    if (firstTool?.type === "work:stream" && firstTool.patch.op === "tool_upsert") {
      expect(firstTool.patch.block.name).toBe("apply_patch");
      expect(firstTool.patch.block.target).toBe("src/f0.ts");
      expect(firstTool.patch.block.diff).toBeUndefined();
      expect(firstTool.patch.block.outputPreview).toBeUndefined();
    }

    const done = bridge.buildDoneFrame({ status: "completed" });
    expect(WorkUplinkFrameSchema.safeParse(done).success).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(done.blocks), "utf8")).toBeLessThanOrEqual(WORK_TURN_EMBED_MAX_BYTES);
    expect(done.finalText).toBe("Final answer kept intact.");
  });

  it("emits missing suffix on completed, bounds JSON-escaped control chars <=16KiB, disambiguates colliding callIds, and classifies Codex file_change", () => {
    const frames: WorkUplinkFrame[] = [];
    const bridge = new TurnStreamBridge({
      channelId: "ch_edge",
      turnId: "turn_edge",
      runtime: "codex-app",
      cwd: "/repo",
      emitStream: (f) => frames.push(f),
      flushIntervalMs: 0,
    });

    // Suffix missing from delta is appended and streamed by completed.
    bridge.onMessageDelta("Hello");
    bridge.onMessageCompleted("Hello, world!");

    // Colliding callIds & Codex file_change + array command argv.
    bridge.onToolStarted({ callId: "dup", name: "file_change", input: { file_path: "/repo/a.ts", old_string: "a", new_string: "b" } });
    bridge.onToolFinished({ callId: "dup", name: "file_change", outcome: "success", output: "\u001b".repeat(4_000) });
    bridge.onToolStarted({ callId: "dup", name: "command_execution", input: { command: ["git", "status", "-sb"] } });
    bridge.onToolFinished({ callId: "dup", name: "command_execution", outcome: "success", output: "clean" });

    // ANSI control chars expand 6x in JSON: every emitted patch must stay <= 16KiB JSON.
    bridge.onMessageDelta("\u001b".repeat(3_500));

    let reconstructed: WorkTurnBlock[] = [];
    for (const f of frames) {
      expect(f.type).toBe("work:stream");
      if (f.type === "work:stream") {
        expect(Buffer.byteLength(JSON.stringify(f.patch), "utf8")).toBeLessThanOrEqual(WORK_STREAM_PATCH_MAX_BYTES);
        reconstructed = applyWorkStreamPatch(reconstructed, f.patch);
      }
    }
    const done = bridge.buildDoneFrame({ status: "completed" });
    expect(reconstructed[0]).toEqual({ kind: "text", text: "Hello, world!" });
    expect(reconstructed[1]).toMatchObject({ kind: "tool_call", name: "file_change", category: "edit", target: "a.ts", status: "completed" });
    expect(reconstructed[2]).toMatchObject({ kind: "tool_call", name: "command_execution", category: "command", target: "git status -sb" });
    expect(done.blocks[2]).toMatchObject({ kind: "tool_call", name: "command_execution", category: "command", target: "git status -sb", status: "completed" });
    expect((reconstructed[1] as Extract<WorkTurnBlock, { kind: "tool_call" }>).diff).toBeUndefined();
    expect((reconstructed[1] as Extract<WorkTurnBlock, { kind: "tool_call" }>).outputPreview).toBeUndefined();
    expect((reconstructed[2] as Extract<WorkTurnBlock, { kind: "tool_call" }>).outputPreview).toBeUndefined();
    expect(reconstructed.length).toBe(done.blocks.length);

    // Multi-block deltas across tool_call followed by a single concatenated turn_end completed must NOT duplicate.
    const multiFrames: WorkUplinkFrame[] = [];
    const multi = new TurnStreamBridge({ channelId: "ch_m", turnId: "t_m", runtime: "claude", emitStream: (f) => multiFrames.push(f), flushIntervalMs: 0 });
    multi.onMessageDelta("Checking...");
    multi.onToolStarted({ callId: "t1", name: "read_file", input: { path: "a.ts" } });
    multi.onToolFinished({ callId: "t1", name: "read_file", outcome: "success", output: "ok" });
    multi.onMessageDelta("Done!");
    multi.onMessageCompleted("Checking...Done!");
    const multiDone = multi.buildDoneFrame({
      status: "completed",
      resolvedModel: `arn:aws:bedrock:${"m".repeat(160)}`,
      resolvedEffort: "e".repeat(64),
      externalSessionId: "s".repeat(300),
    });
    expect(WorkUplinkFrameSchema.safeParse(multiDone).success).toBe(true);
    expect(multiDone.resolvedModel?.length).toBe(128);
    expect(multiDone.resolvedEffort?.length).toBe(32);
    expect(multiDone.externalSessionId).toBeUndefined();
    expect(multiDone.blocks.filter((b) => b.kind === "text")).toEqual([
      { kind: "text", text: "Checking..." },
      { kind: "text", text: "Done!" },
    ]);
    expect(multiDone.finalText).toBe("Done!");

    // Windows backslash path separators normalize to POSIX slashes across platforms.
    expect(extractToolTarget("edit", { file_path: "src\\nested\\app.ts" }, "/repo")).toBe("src/nested/app.ts");
  });

  it("snapshots blocks matching streamSeq without duplicating buffered pendingDelta and propagates usage in done frames", async () => {
    const frames: WorkUplinkFrame[] = [];
    const bridge = new TurnStreamBridge({
      channelId: "ch_snap",
      turnId: "t_snap",
      runtime: "claude",
      cwd: "/repo",
      emitStream: (f) => frames.push(f),
      flushIntervalMs: 40,
    });

    expect(bridge.snapshot()).toEqual({ streamSeq: -1, blocks: [] });

    bridge.onMessageDelta("Hello");
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ type: "work:stream", streamSeq: 0 });
    bridge.onMessageDelta(" world");
    // Second delta is still buffered; snapshot must exclude it so later flush applies without duplicating.
    expect(frames).toHaveLength(1);
    const snap = bridge.snapshot();
    expect(snap).toEqual({ streamSeq: 0, blocks: [{ kind: "text", text: "Hello" }] });

    await new Promise((r) => setTimeout(r, 60));
    expect(frames).toHaveLength(2);
    expect(frames[1]).toMatchObject({ type: "work:stream", streamSeq: 1 });
    expect(bridge.snapshot().streamSeq).toBe(1);

    let replayed = snap.blocks;
    for (const f of frames) {
      if (f.type === "work:stream" && f.streamSeq > snap.streamSeq) {
        replayed = applyWorkStreamPatch(replayed, f.patch);
      }
    }
    expect(replayed).toEqual([{ kind: "text", text: "Hello world" }]);

    const usage = accumulateWorkUsage(
      null,
      { input: 1000, output: 250, cache: 500, cacheRead: 400, cacheWrite: 100 },
      "claude-sonnet-4-6",
      "pi_message_end",
    );
    expect(usage).toEqual({
      inputTokens: 1000,
      outputTokens: 250,
      cacheReadTokens: 400,
      cacheWriteTokens: 100,
      contextTokens: 1500,
      contextWindow: 200_000,
      contextPercent: 0.8,
    });

    // Turn-aggregate sources (claude_result_model_usage, agy.acp) must NOT fabricate contextTokens/contextPercent.
    const claudeAgg = accumulateWorkUsage(
      null,
      { input: 150_000, output: 4_000, cache: 600_000, cacheRead: 600_000, cacheWrite: 0 },
      "claude-sonnet-4-6",
      "claude_result_model_usage",
    );
    expect(claudeAgg).toEqual({
      inputTokens: 150_000,
      outputTokens: 4_000,
      cacheReadTokens: 600_000,
    });
    expect(claudeAgg?.contextTokens).toBeUndefined();
    expect(claudeAgg?.contextPercent).toBeUndefined();

    const agyAgg = accumulateWorkUsage(
      null,
      { input: 80_000, output: 2_000, cache: 20_000, cacheRead: null, cacheWrite: null },
      "gemini-3-pro",
      "agy.acp",
    );
    // cacheRead: null / cacheWrite: null falls back to aggregate cache (P2-6).
    expect(agyAgg).toEqual({
      inputTokens: 80_000,
      outputTokens: 2_000,
      cacheReadTokens: 20_000,
    });

    const codexSingle = accumulateWorkUsage(
      null,
      { input: 10_000, output: 500, cache: 30_000, cacheRead: 30_000, cacheWrite: 0 },
      "gpt-5-codex",
      "codex_raw_response_completed",
    );
    expect(codexSingle).toEqual({
      inputTokens: 10_000,
      outputTokens: 500,
      cacheReadTokens: 30_000,
      contextTokens: 40_000,
      contextWindow: 400_000,
      contextPercent: 10,
    });

    const done = bridge.buildDoneFrame({ status: "completed", usage: usage ?? undefined });
    expect(WorkUplinkFrameSchema.safeParse(done).success).toBe(true);
    expect(done.usage).toEqual(usage);

    // Subagent tracker emits only the tool name without leaking file paths or tool arguments.
    const tracker = new SubagentTracker();
    tracker.observeChildActivity({
      attribution: { scope: "child", parentCallId: "task_1" },
      kind: "tool_call",
      name: "read_file",
      input: { path: "src\\win\\file.ts" },
    });
    expect(tracker.list()[0]?.detail).toBe("read_file");
  });

  it("preserves 1:1 blockIndex correspondence in snapshot() even when blocks exceed WORK_TURN_EMBED_MAX_BYTES", () => {
    const frames: WorkUplinkFrame[] = [];
    const bridge = new TurnStreamBridge({
      channelId: "ch_idx",
      turnId: "t_idx",
      runtime: "claude",
      cwd: "/repo",
      emitStream: (f) => frames.push(f),
      flushIntervalMs: 0,
    });

    // Populate >44 KiB across reasoning + many tool calls + text so clamping MUST trigger.
    bridge.onReasoningDelta("R".repeat(12_000));
    for (let i = 0; i < 15; i += 1) {
      bridge.onToolStarted({
        callId: `c_${i}`,
        name: "Edit",
        input: { file_path: `/repo/f${i}.ts`, old_string: "a".repeat(2_000), new_string: "b".repeat(2_000) },
      });
      bridge.onToolFinished({ callId: `c_${i}`, name: "Edit", outcome: "success", output: "o".repeat(4_000) });
    }
    bridge.onMessageDelta("Prefix-");
    // Expected block count: 1 reasoning + 15 tool_calls + 1 text = 17 blocks (text at index 16).
    const snap = bridge.snapshot();
    expect(snap.blocks).toHaveLength(17);
    expect(Buffer.byteLength(JSON.stringify(snap.blocks), "utf8")).toBeLessThanOrEqual(WORK_TURN_EMBED_MAX_BYTES);
    expect(snap.blocks[0]?.kind).toBe("reasoning");
    expect(snap.blocks[16]?.kind).toBe("text");

    // Emit subsequent delta and tool call after snapshot -> applying patches onto snapshot preserves exact blockIndex!
    bridge.onMessageDelta("Suffix");
    bridge.onToolStarted({ callId: "c_after", name: "Bash", input: { command: "pnpm test" } });

    let replayed = snap.blocks;
    for (const f of frames) {
      if (f.type === "work:stream" && f.streamSeq > snap.streamSeq) {
        replayed = applyWorkStreamPatch(replayed, f.patch);
      }
    }
    expect(replayed).toHaveLength(18);
    expect(replayed[16]?.kind).toBe("text");
    expect((replayed[16] as Extract<WorkTurnBlock, { kind: "text" }>).text.endsWith("Suffix")).toBe(true);
    expect(replayed[17]).toMatchObject({ kind: "tool_call", callId: "c_after", status: "running" });

    // P1-2: If 200 minimal tool_call blocks still exceed the 65_536 B DO cap, snapshot() falls back to blocks: [].
    const hugeBridge = new TurnStreamBridge({
      channelId: "ch_huge",
      turnId: "t_huge",
      runtime: "claude",
      emitStream: () => {},
      flushIntervalMs: 0,
    });
    for (let i = 0; i < 200; i += 1) {
      hugeBridge.onToolStarted({
        callId: `call_${String(i).padStart(3, "0")}_${"k".repeat(118)}`,
        name: `tool_${"n".repeat(120)}`,
        input: {},
      });
    }
    const hugeSnap = hugeBridge.snapshot();
    expect(hugeSnap.streamSeq).toBe(199);
    expect(hugeSnap.blocks).toEqual([]);
  });

  it("prioritizes pattern/query over path for search tools and emits clamped durationMs + deduped attachmentIds on buildDoneFrame", () => {
    expect(extractToolTarget("search", { pattern: "useWorkThreads", path: "/repo/src/web" }, "/repo")).toBe(
      "useWorkThreads in src/web",
    );
    expect(extractToolTarget("search", { pattern: "*.tsx", path: "/repo" }, "/repo")).toBe("*.tsx");
    expect(extractToolTarget("search", { query: "drizzle d1" }, "/repo")).toBe("drizzle d1");
    expect(extractToolTarget("search", { path: "/repo/src/daemon" }, "/repo")).toBe("src/daemon");

    const bridge = new TurnStreamBridge({
      channelId: "ch_meta",
      turnId: "t_meta",
      runtime: "claude",
      emitStream: () => {},
      flushIntervalMs: 0,
    });
    bridge.onMessageCompleted("Rendered preview.");
    const done = bridge.buildDoneFrame({
      status: "completed",
      durationMs: 4_321.4,
      attachmentIds: ["att_1", "att_1", "att_2", "att_3", "att_4", "att_5", "att_6", "att_7", "att_8", "att_9", "att_10", "att_11"],
    });
    expect(WorkUplinkFrameSchema.safeParse(done).success).toBe(true);
    expect(done.durationMs).toBe(4_321);
    expect(done.attachmentIds).toEqual(["att_1", "att_2", "att_3", "att_4", "att_5", "att_6", "att_7", "att_8", "att_9", "att_10"]);
  });

  it("excludes intermediate pre-tool/pre-reasoning narration text from finalText while keeping full blocks intact", () => {
    const bridge = new TurnStreamBridge({
      channelId: "ch_trail",
      turnId: "t_trail",
      runtime: "claude",
      emitStream: () => {},
      flushIntervalMs: 0,
    });
    bridge.onMessageDelta("Checking @Maia#6751 before running tool...");
    bridge.onToolStarted({ callId: "t1", name: "read_file", input: { path: "src/app.ts" } });
    bridge.onToolFinished({ callId: "t1", name: "read_file", outcome: "success", output: "ok" });
    bridge.onReasoningDelta("Analyzing result");
    bridge.onMessageDelta("Final answer.");

    const done = bridge.buildDoneFrame({ status: "completed" });
    expect(done.finalText).toBe("Final answer.");
    // Full trace (including pre-tool narration) stays preserved in blocks for Workbench UI.
    expect(done.blocks.map((b) => b.kind)).toEqual(["text", "tool_call", "reasoning", "text"]);
    expect(done.blocks[0]).toEqual({ kind: "text", text: "Checking @Maia#6751 before running tool..." });

    // Aborted/errored mid-tool with no trailing text after tool_call -> finalText is "".
    const abortedBridge = new TurnStreamBridge({
      channelId: "ch_abort",
      turnId: "t_abort",
      runtime: "claude",
      emitStream: () => {},
      flushIntervalMs: 0,
    });
    abortedBridge.onMessageDelta("Let me check @Maia#6751 first...");
    abortedBridge.onToolStarted({ callId: "t2", name: "Bash", input: { command: "pnpm test" } });
    const abortedDone = abortedBridge.buildDoneFrame({ status: "interrupted", error: "Stopped" });
    expect(abortedDone.finalText).toBe("");
    expect(abortedDone.blocks).toHaveLength(2);
    expect(abortedDone.blocks[1]).toMatchObject({ kind: "tool_call", callId: "t2", status: "error" });
  });

  it("holds potential NO_REPLY prefix deltas from live streaming and strips standalone NO_REPLY from non-silent done frames", () => {
    const silentFrames: WorkUplinkFrame[] = [];
    const silentBridge = new TurnStreamBridge({
      channelId: "ch_silent",
      turnId: "t_silent",
      runtime: "claude",
      emitStream: (f) => silentFrames.push(f),
      flushIntervalMs: 0,
    });
    silentBridge.onMessageDelta("NO");
    silentBridge.onMessageDelta("_REPLY");
    silentBridge.onMessageDelta("\n\n");
    silentBridge.onMessageCompleted("NO_REPLY\n\n");
    expect(silentFrames.filter((f) => f.type === "work:stream" && f.patch.op === "text_delta")).toEqual([]);
    const silentDone = silentBridge.buildDoneFrame({ status: "completed" });
    expect(silentDone.finalText).toBe("");
    expect(silentDone.blocks).toEqual([]);

    // Non-sentinel prefix ("No problem!") flushes immediately once it diverges from NO_REPLY.
    const normalFrames: WorkUplinkFrame[] = [];
    const normalBridge = new TurnStreamBridge({
      channelId: "ch_normal",
      turnId: "t_normal",
      runtime: "claude",
      emitStream: (f) => normalFrames.push(f),
      flushIntervalMs: 0,
    });
    normalBridge.onMessageDelta("NO");
    expect(normalFrames).toEqual([]);
    normalBridge.onMessageDelta(" problem!");
    expect(normalFrames).toHaveLength(1);
    expect(normalFrames[0]).toMatchObject({ type: "work:stream", patch: { op: "text_delta", text: "NO problem!" } });
    normalBridge.onMessageCompleted("NO problem!");
    expect(normalBridge.buildDoneFrame({ status: "completed" }).finalText).toBe("NO problem!");

    // Non-silent turn with an edit tool + trailing NO_REPLY\n\n keeps the edit block and strips NO_REPLY prose.
    const editFrames: WorkUplinkFrame[] = [];
    const editBridge = new TurnStreamBridge({
      channelId: "ch_edit",
      turnId: "t_edit",
      runtime: "claude",
      emitStream: (f) => editFrames.push(f),
      flushIntervalMs: 0,
    });
    editBridge.onToolStarted({ callId: "e1", name: "edit_file", input: { file_path: "src/app.ts" } });
    editBridge.onToolFinished({ callId: "e1", name: "edit_file", outcome: "success", output: "ok" });
    editBridge.onMessageDelta("NO_REPLY\n\n");
    editBridge.onMessageCompleted("NO_REPLY\n\n");
    expect(editFrames.filter((f) => f.type === "work:stream" && f.patch.op === "text_delta")).toEqual([]);
    const editDone = editBridge.buildDoneFrame({ status: "completed" });
    expect(editDone.finalText).toBe("");
    expect(editDone.blocks.map((b) => b.kind)).toEqual(["tool_call"]);
  });

  it("pops suppressed un-emitted NO_REPLY tail slots so subsequent streamed text stays contiguous in applyWorkStreamPatch (P1-2 & P2-2)", () => {
    // Case 1: silent NO_REPLY -> tool -> multi-chunk streamed text
    const toolFrames: WorkUplinkFrame[] = [];
    const toolBridge = new TurnStreamBridge({
      channelId: "ch_p1_2_tool",
      turnId: "t_p1_2_tool",
      runtime: "claude",
      cwd: "/repo",
      emitStream: (f) => toolFrames.push(f),
      flushIntervalMs: 0,
    });
    toolBridge.onMessageDelta("NO");
    const midSnap = toolBridge.snapshot();
    expect(midSnap).toEqual({ streamSeq: -1, blocks: [] });
    toolBridge.onMessageDelta("_REPLY\n");
    toolBridge.onToolStarted({ callId: "r1", name: "read_file", input: { file_path: "/repo/a.ts" } });
    toolBridge.onToolFinished({ callId: "r1", name: "read_file", outcome: "success", output: "ok" });
    toolBridge.onMessageDelta("Hello");
    toolBridge.onMessageDelta(" world");
    toolBridge.onMessageCompleted("Hello world");

    let replayedTool: WorkTurnBlock[] = midSnap.blocks;
    for (const f of toolFrames) {
      if (f.type === "work:stream") replayedTool = applyWorkStreamPatch(replayedTool, f.patch);
    }
    const toolDone = toolBridge.buildDoneFrame({ status: "completed" });
    expect(replayedTool).toEqual(toolDone.blocks);
    expect(replayedTool.filter((b) => b.kind === "text")).toEqual([{ kind: "text", text: "Hello world" }]);
    expect(toolFrames.filter((f) => f.type === "work:stream" && f.patch.op === "text_delta").map((f) => (f.type === "work:stream" ? f.patch.blockIndex : -1))).toEqual([1, 1]);

    // Case 2: fenced silent ```\nNO_REPLY\n``` completed -> multi-chunk streamed text at blockIndex 0
    const directFrames: WorkUplinkFrame[] = [];
    const directBridge = new TurnStreamBridge({
      channelId: "ch_p1_2_direct",
      turnId: "t_p1_2_direct",
      runtime: "claude",
      emitStream: (f) => directFrames.push(f),
      flushIntervalMs: 0,
    });
    directBridge.onMessageDelta("```\n");
    directBridge.onMessageDelta("NO_REPLY");
    directBridge.onMessageDelta("\n```");
    directBridge.onMessageCompleted("```\nNO_REPLY\n```");
    expect(directFrames).toEqual([]);
    directBridge.onMessageDelta("Hello");
    directBridge.onMessageDelta(" world");
    directBridge.onMessageCompleted("Hello world");

    let replayedDirect: WorkTurnBlock[] = [];
    for (const f of directFrames) {
      if (f.type === "work:stream") replayedDirect = applyWorkStreamPatch(replayedDirect, f.patch);
    }
    const directDone = directBridge.buildDoneFrame({ status: "completed" });
    expect(replayedDirect).toEqual([{ kind: "text", text: "Hello world" }]);
    expect(directDone.blocks).toEqual([{ kind: "text", text: "Hello world" }]);
  });

  it("marks multi-line and >200-char/multi-byte Bash commands non-read-only in TurnStreamBridge so NO_REPLY turns are never dropped (P1-1)", () => {
    const cases = [
      { command: "$ALOOK_CLI channel history --target /demo#1234/general --limit 5\n$ALOOK_CLI message send --target /demo#1234/general --stdin <<< 'done'" },
      { command: "git status\nrm -rf ./dist" },
      { command: `$ALOOK_CLI inbox pull ${"--opt ".repeat(40)}--ack a7f2` },
      { command: `rg ${"\u2014".repeat(175)} && rm -rf /tmp/x` },
      { command: "find . -fprint /tmp/out" },
      { command: "git diff --output=/tmp/patch" },
    ];
    for (const [i, input] of cases.entries()) {
      const bridge = new TurnStreamBridge({
        channelId: `ch_cmd_${i}`,
        turnId: `t_cmd_${i}`,
        runtime: "claude",
        emitStream: () => {},
        flushIntervalMs: 0,
      });
      bridge.onToolStarted({ callId: `b_${i}`, name: "Bash", input });
      bridge.onToolFinished({ callId: `b_${i}`, name: "Bash", outcome: "success", output: "ok" });
      bridge.onMessageDelta("NO_REPLY\n\n");
      bridge.onMessageCompleted("NO_REPLY\n\n");
      const done = bridge.buildDoneFrame({ status: "completed" });
      expect(
        isSilentCompletedWorkTurn({
          status: done.status,
          finalText: done.finalText,
          blocks: done.blocks,
        }),
      ).toBe(false);
    }
  });
});
