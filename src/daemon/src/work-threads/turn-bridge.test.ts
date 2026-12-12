import { describe, expect, it } from "vitest";
import {
  WORK_STREAM_PATCH_MAX_BYTES,
  WORK_TOOL_DIFF_PREVIEW_MAX_BYTES,
  WORK_TOOL_OUTPUT_PREVIEW_MAX_BYTES,
  WORK_TURN_EMBED_MAX_BYTES,
  WorkUplinkFrameSchema,
  applyWorkStreamPatch,
  type WorkTurnBlock,
  type WorkUplinkFrame,
} from "@alook/shared/community-cli-contract";
import { extractToolTarget } from "./tool-normalizer.js";
import { TurnStreamBridge } from "./turn-bridge.js";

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
        diff: { added: 3, removed: 2, preview: "-const a = 1;\n-\n+const a = 2;\n+const b = 3;\n+" },
        outputPreview: "Updated src/app.ts",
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
      expect(firstTool.patch.block.target).toBe("src/f0.ts");
      expect(Buffer.byteLength(firstTool.patch.block.diff?.preview ?? "", "utf8")).toBeLessThanOrEqual(WORK_TOOL_DIFF_PREVIEW_MAX_BYTES);
      expect(Buffer.byteLength(firstTool.patch.block.outputPreview ?? "", "utf8")).toBeLessThanOrEqual(WORK_TOOL_OUTPUT_PREVIEW_MAX_BYTES);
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
    expect(reconstructed[1]).toMatchObject({ kind: "tool_call", category: "edit", target: "a.ts", diff: { added: 1, removed: 1 } });
    expect(reconstructed[2]).toMatchObject({ kind: "tool_call", category: "command", target: "git status -sb" });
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

    // Windows backslash path separators normalize to POSIX slashes across platforms.
    expect(extractToolTarget("edit", { file_path: "src\\nested\\app.ts" }, "/repo")).toBe("src/nested/app.ts");
  });
});
