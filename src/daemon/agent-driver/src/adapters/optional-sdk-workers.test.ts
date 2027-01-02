import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProbeResult } from "../internal/adapter.js";
import type { SdkWorkerEvent, SdkWorkerSession } from "../internal/sdk-worker-api.js";
import {
  appendControl,
  createTempDirTracker,
  readNdjson,
  waitFor,
  writeCopilotSdkFixture,
  writeCursorSdkFixture,
  writePiDurableSdkFixture,
  writeQoderSdkFixture,
} from "../testing/liveness-child-fixtures.spec.js";
import { piDurableWorker } from "./pi-durable/worker.js";
import { copilotWorker } from "./copilot/worker.js";
import { qoderWorker } from "./qoder/worker.js";
import { cursorSdkWorker } from "./cursor-sdk/worker.js";

const tempDirs = createTempDirTracker();

function mockDynamicImport(overrides?: Record<string, string>) {
  vi.spyOn(globalThis, "Function").mockImplementationOnce(function () {
    return async (specifier: string) => {
      if (overrides && specifier.startsWith("data:text/javascript")) {
        return { resolve: (name: string) => name };
      }
      return import(overrides?.[specifier] ? pathToFileURL(overrides[specifier]!).href : specifier);
    };
  } as unknown as FunctionConstructor);
}

function piDurablePeerMap(dir: string): Record<string, string> {
  const base = join(dir, "node_modules", "@earendil-works");
  return {
    "@earendil-works/pi-ai": join(base, "pi-ai", "index.mjs"),
    "@earendil-works/pi-ai/models": join(base, "pi-ai", "models.mjs"),
    "@earendil-works/pi-ai/providers/all": join(base, "pi-ai", "providers.mjs"),
    "@earendil-works/chord/context": join(base, "chord", "context.mjs"),
    "@earendil-works/pi-durable/storage/sqlite/node": join(base, "pi-durable", "storage.mjs"),
    "@earendil-works/pi-durable/env/node": join(base, "pi-durable", "env.mjs"),
    "@earendil-works/pi-durable/tools": join(base, "pi-durable", "tools.mjs"),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  tempDirs.cleanup();
});

describe("Optional SDK workers in-process protocol & liveness coverage", () => {
  it("cursor-sdk worker: probe, catalog, resume/missing, streaming tools/usage, steer, interrupt", async () => {
    const dir = tempDirs.make("alook-wk-csdk-");
    const moduleUrl = pathToFileURL(writeCursorSdkFixture(dir)).href;

    mockDynamicImport();
    const probe = await cursorSdkWorker({ moduleUrl, cwd: dir, config: {}, probe: { includeModels: true } }, () => {});
    expect((probe as ProbeResult).status).toBe("healthy");

    mockDynamicImport();
    await expect(cursorSdkWorker({ moduleUrl, cwd: dir, config: {} }, () => {})).rejects.toMatchObject({
      code: "incompatible_configuration",
    });

    mockDynamicImport();
    await expect(
      cursorSdkWorker({ moduleUrl, cwd: dir, config: { model: "m1", reasoningEffort: "bad" } }, () => {}),
    ).rejects.toMatchObject({ code: "incompatible_configuration" });

    mockDynamicImport();
    await expect(
      cursorSdkWorker({ moduleUrl, cwd: dir, sessionId: "missing", config: { model: "m1" } }, () => {}),
    ).rejects.toMatchObject({ code: "reset_required" });

    const events: SdkWorkerEvent[] = [];
    mockDynamicImport();
    const session = await cursorSdkWorker(
      { moduleUrl, cwd: dir, sessionId: "csdk-resumed", config: { model: "m1", reasoningEffort: "high" } },
      (e) => events.push(e),
    ) as SdkWorkerSession;
    try {
      expect(await session.send({ text: "busy-when-idle", mode: "busy" })).toEqual({
        ok: false,
        reason: "runtime_busy",
      });
      await session.send({ text: "r1", mode: "idle", terminalOwner: "cs:1" });
      expect(await session.send({ text: "idle-when-busy", mode: "idle" })).toEqual({
        ok: false,
        reason: "runtime_busy",
      });
      expect(await session.send({ text: "st-ok", mode: "busy" })).toMatchObject({ ok: true, acceptedAs: "steer" });
      writeFileSync(join(dir, "return-follow-up"), "1");
      expect(await session.send({ text: "st-fu", mode: "busy" })).toMatchObject({ ok: false, reason: "runtime_busy" });
      writeFileSync(join(dir, "throw-next-steer"), "1");
      expect(await session.send({ text: "st-err", mode: "busy" })).toMatchObject({ ok: false, reason: "runtime_busy" });

      appendControl(dir, { cmd: "complete", rich: true });
      await waitFor(() => expect(events.filter((e) => e.kind === "turn_end")).toHaveLength(1));
      expect(events).toContainEqual(expect.objectContaining({ kind: "tool_call", callId: "tc-1" }));
      expect(events).toContainEqual(expect.objectContaining({
        kind: "tool_output",
        callId: "tc-1",
        outcome: "success",
      }));
      expect(events).toContainEqual(expect.objectContaining({ kind: "telemetry", name: "token_usage" }));
      expect(events).toContainEqual(expect.objectContaining({ kind: "assistant_message_completed" }));

      await session.send({ text: "r2", mode: "idle", terminalOwner: "cs:2" });
      appendControl(dir, { cmd: "complete", status: "error" });
      await waitFor(() => expect(events.filter((e) => e.kind === "turn_end")).toHaveLength(2));
      expect(events).toContainEqual(expect.objectContaining({ kind: "error", code: "cursor_sdk_run_failed" }));

      await session.send({ text: "r3", mode: "idle", terminalOwner: "cs:3" });
      expect(await session.interrupt()).toBe(true);
      await waitFor(() => expect(events.filter((e) => e.kind === "turn_end")).toHaveLength(3));
    } finally {
      await session.close();
      expect(await session.send({ text: "closed", mode: "idle" })).toEqual({ ok: false, reason: "closed" });
    }
  });

  it("copilot worker: probe, resume/missing, stale-idle, active.idle, tools, errors, usage", async () => {
    const dir = tempDirs.make("alook-wk-cop-");
    const moduleUrl = pathToFileURL(writeCopilotSdkFixture(dir)).href;

    mockDynamicImport();
    const probe = await copilotWorker({ moduleUrl, cwd: dir, config: {}, probe: { includeModels: true } }, () => {});
    expect((probe as ProbeResult).status).toBe("healthy");

    mockDynamicImport();
    await expect(
      copilotWorker({ moduleUrl, cwd: dir, sessionId: "missing", config: {} }, () => {}),
    ).rejects.toMatchObject({ code: "reset_required" });

    const events: SdkWorkerEvent[] = [];
    mockDynamicImport();
    const session = await copilotWorker(
      {
        moduleUrl,
        cwd: dir,
        sessionId: "cop-resumed",
        instructions: "inst",
        config: { model: "gpt-5", reasoningEffort: "high" },
      },
      (e) => events.push(e),
    ) as SdkWorkerSession;
    const emitEvent = (event: Record<string, unknown>) => appendControl(dir, { cmd: "emit_event", event });
    try {
      writeFileSync(join(dir, "throw-next-idle"), "1");
      await expect(
        session.send({ text: "fail-idle", mode: "idle", terminalOwner: "cop:0" }),
      ).rejects.toThrow("idle send failed");

      writeFileSync(join(dir, "stale-idle-before-ack"), "1");
      await session.send({
        text: "r1",
        mode: "idle",
        terminalOwner: "cop:1",
        inputs: [{ commandId: "r1", attemptId: "r1" }],
      });
      expect(events.filter((e) => e.kind === "turn_end")).toHaveLength(0);

      emitEvent({ type: "session.model_change", data: { newModel: "gpt-5", reasoningEffort: "high" } });
      emitEvent({ type: "assistant.reasoning_delta", data: { deltaContent: "think" } });
      emitEvent({ type: "tool.execution_start", data: { toolCallId: "t1", toolName: "Bash", arguments: {} } });
      emitEvent({ type: "tool.execution_complete", data: { toolCallId: "t1", success: true, result: "ok" } });
      emitEvent({
        type: "assistant.usage",
        data: {
          model: "gpt-5",
          responseId: "u1",
          inputTokens: 5,
          outputTokens: 3,
          cacheReadTokens: 1,
          cacheWriteTokens: 1,
        },
      });
      emitEvent({ type: "tool.execution_start", agentId: "sub1", data: { parentToolCallId: "p1" } });
      emitEvent({ type: "session.error", data: { eligibleForAutoSwitch: true, message: "rate limit" } });
      emitEvent({
        type: "session.warning",
        data: { warningType: "policy_blocked", originatingMessageId: "m-2", message: "blocked" },
      });
      writeFileSync(join(dir, "skip-next-ack"), "1");
      await session.send({ text: "st1", mode: "busy", inputs: [{ commandId: "c1", attemptId: "c1" }] });
      appendControl(dir, { cmd: "complete" });
      await waitFor(() => expect(events.filter((e) => e.kind === "turn_end")).toHaveLength(1));

      // P1-2: hit active.idle === true while root.inFlight > 0 -> immediate runtime_busy!
      await session.send({ text: "r2", mode: "idle", terminalOwner: "cop:2" });
      writeFileSync(join(dir, "hold-busy-after-idle"), "1");
      const held = session.send({ text: "hold-busy", mode: "busy" });
      await waitFor(() => expect(readNdjson(join(dir, "sends.ndjson")).length).toBeGreaterThanOrEqual(5));
      expect(await session.send({ text: "blocked-by-active-idle", mode: "busy" })).toEqual({
        ok: false,
        reason: "runtime_busy",
      });
      appendControl(dir, { cmd: "release_busy" });
      await held;
      await waitFor(() => expect(events.filter((e) => e.kind === "turn_end")).toHaveLength(2));

      // Idle-then-throw busy send + session.error + interrupt.
      await session.send({ text: "r3", mode: "idle", terminalOwner: "cop:3" });
      writeFileSync(join(dir, "idle-then-throw-busy"), "1");
      expect(await session.send({ text: "st2", mode: "busy" })).toEqual({
        ok: false,
        reason: "runtime_busy",
        error: "session already idle",
      });
      await waitFor(() => expect(events.filter((e) => e.kind === "turn_end")).toHaveLength(3));

      await session.send({ text: "r4", mode: "idle", terminalOwner: "cop:4" });
      appendControl(dir, { cmd: "emit_event", event: { type: "session.error", data: { message: "fatal" } } });
      expect(await session.interrupt()).toBe(true);
      await waitFor(() => expect(events.filter((e) => e.kind === "turn_end")).toHaveLength(4));
    } finally {
      await session.close();
      expect(await session.send({ text: "closed", mode: "idle" })).toEqual({ ok: false, reason: "closed" });
    }
  });

  it("qoder worker: probe, resume/missing, streaming tools/usage, child frames, error result, cancel", async () => {
    const dir = tempDirs.make("alook-wk-qoder-");
    const moduleUrl = pathToFileURL(writeQoderSdkFixture(dir)).href;

    mockDynamicImport();
    const probe = await qoderWorker({ moduleUrl, cwd: dir, config: {}, probe: { includeModels: true } }, () => {});
    expect((probe as ProbeResult).status).toBe("healthy");

    mockDynamicImport();
    await expect(
      qoderWorker({ moduleUrl, cwd: dir, sessionId: "missing", config: {} }, () => {}),
    ).rejects.toMatchObject({ code: "reset_required" });

    const events: SdkWorkerEvent[] = [];
    mockDynamicImport();
    const session = await qoderWorker(
      { moduleUrl, cwd: dir, instructions: "inst", config: { model: "q-1", reasoningEffort: "high" } },
      (e) => events.push(e),
    ) as SdkWorkerSession;
    try {
      expect(await session.send({ text: "busy-when-idle", mode: "busy" })).toEqual({
        ok: false,
        reason: "runtime_busy",
      });
      await session.send({ text: "rich", mode: "idle", terminalOwner: "q:1" });
      await waitFor(() => expect(readNdjson(join(dir, "qoder-msgs.ndjson"))).toHaveLength(1));
      appendControl(dir, { cmd: "complete_all", rich: true, isError: true });
      await waitFor(() => expect(events.filter((e) => e.kind === "turn_end")).toHaveLength(1));
      expect(events).toContainEqual(expect.objectContaining({ kind: "tool_call", callId: "tu-1" }));
      expect(events).toContainEqual(expect.objectContaining({ kind: "tool_output", callId: "tu-1" }));
      expect(events).toContainEqual(expect.objectContaining({ kind: "telemetry", name: "token_usage" }));
      expect(events).toContainEqual(expect.objectContaining({ kind: "error", code: "qoder_turn_failed" }));

      await session.send({ text: "cancel", mode: "idle", terminalOwner: "q:2" });
      await waitFor(() => expect(readNdjson(join(dir, "qoder-msgs.ndjson"))).toHaveLength(2));
      expect(await session.interrupt()).toBe(true);
      appendControl(dir, { cmd: "idle_noise" });
      appendControl(dir, { cmd: "start_and_cancel_last" });
      await waitFor(() => expect(events.filter((e) => e.kind === "turn_end")).toHaveLength(2));
      expect(events).toContainEqual({ kind: "compaction_started" });
      expect(events).toContainEqual({ kind: "compaction_finished" });
    } finally {
      await session.close();
      expect(await session.send({ text: "closed", mode: "idle" })).toEqual({ ok: false, reason: "closed" });
    }
  });

  it("pi-durable worker: probe, creds, resume/missing, live deltas/tools/compaction, interrupt, steer", async () => {
    const dir = tempDirs.make("alook-wk-pd-");
    const moduleUrl = pathToFileURL(writePiDurableSdkFixture(dir)).href;
    const peers = piDurablePeerMap(dir);

    mockDynamicImport(peers);
    const probe = await piDurableWorker(
      {
        moduleUrl,
        cwd: dir,
        config: { provider: { kind: "builtin", providerId: "openai", apiKey: "k" } },
        probe: { includeModels: true },
      },
      () => {},
    );
    expect((probe as ProbeResult).status).toBe("healthy");

    mockDynamicImport(peers);
    await expect(
      piDurableWorker(
        { moduleUrl, cwd: dir, storageDir: dir, sessionId: "999", config: { model: "openai/gpt" } },
        () => {},
      ),
    ).rejects.toMatchObject({ code: "reset_required" });

    const events: SdkWorkerEvent[] = [];
    mockDynamicImport(peers);
    const session = await piDurableWorker(
      {
        moduleUrl,
        cwd: dir,
        storageDir: dir,
        sessionId: "77",
        config: { model: "openai/gpt", reasoningEffort: "high" },
      },
      (e) => events.push(e),
    ) as SdkWorkerSession;
    try {
      expect(await session.send({ text: "busy-when-idle", mode: "busy" })).toEqual({
        ok: false,
        reason: "runtime_busy",
      });
      await session.send({ text: "r1", mode: "idle", terminalOwner: "pd:1" });
      appendControl(dir, { cmd: "report", message: "status note" });
      appendControl(dir, {
        cmd: "live",
        live: {
          run: { taskId: "t1" },
          generation: {
            attempt: 1,
            message: { content: [{ type: "thinking", thinking: "t" }, { type: "text", text: "hi" }] },
          },
          tools: [{ callId: "live-1", name: "Read", status: "running" }],
          compactions: [{ blocking: true }],
        },
      });
      await waitFor(() => expect(events).toContainEqual({ kind: "compaction_started" }));
      appendControl(dir, { cmd: "complete", withTool: true, live: { compactions: [] } });
      await waitFor(() => expect(events.filter((e) => e.kind === "turn_end")).toHaveLength(1));
      expect(events).toContainEqual({ kind: "compaction_finished" });
      expect(events).toContainEqual(expect.objectContaining({ kind: "telemetry", name: "token_usage" }));
      expect(events).toContainEqual(expect.objectContaining({ kind: "tool_output", callId: "tc-1" }));

      // ConversationIdle steer race settles root.
      await session.send({ text: "r2", mode: "idle", terminalOwner: "pd:2" });
      writeFileSync(join(dir, "race-complete-then-idle"), "1");
      expect(await session.send({ text: "st", mode: "busy" })).toEqual({ ok: false, reason: "runtime_busy" });
      await waitFor(() => expect(events.filter((e) => e.kind === "turn_end")).toHaveLength(2));

      // Interrupt settles root as interrupted.
      await session.send({ text: "r3", mode: "idle", terminalOwner: "pd:3" });
      expect(await session.interrupt()).toBe(true);
      await waitFor(() => expect(events.filter((e) => e.kind === "turn_end")).toHaveLength(3));
    } finally {
      await session.close();
      expect(await session.send({ text: "closed", mode: "idle" })).toEqual({ ok: false, reason: "closed" });
    }
  });
});
