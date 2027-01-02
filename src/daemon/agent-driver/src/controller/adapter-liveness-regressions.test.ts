import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdapterEvent, VendorSessionHandle } from "../internal/adapter.js";
import { SdkLane } from "./sdk-host.js";
import { buildSdkWorkerArtifact } from "../testing/sdk-worker-artifact.spec.js";
import {
  appendControl,
  assistantTexts,
  completedTurns,
  createAgyRealDriver,
  createTempDirTracker,
  deferred,
  openRealSession,
  readNdjson,
  startOpenCodeHarness,
  waitFor,
  writeAcpCliFixture,
  writeClaudeCliFixture,
  writeCodexCliFixture,
  writeCopilotSdkFixture,
  writeCursorSdkFixture,
  writePiDurableSdkFixture,
  writeQoderSdkFixture,
} from "../testing/liveness-child-fixtures.spec.js";
import { NativeExecutionReader, NativeSessionActivityReader } from "../adapters/agy/execution.js";
import { CodexDriver } from "../adapters/codex/index.js";
import { PiDriver } from "../adapters/pi/index.js";

const EMPTY_PREPARED = {
  environmentLayers: {
    base: {},
    hostStatic: {},
    identityProtected: {},
    platformProtected: {},
    runtimeProtected: {},
    networkProtected: {},
    credentialSensitive: {},
  },
  release: async () => {},
};

const tempDirs = createTempDirTracker();
let artifact: Awaited<ReturnType<typeof buildSdkWorkerArtifact>>;

beforeAll(async () => {
  artifact = await buildSdkWorkerArtifact();
}, 45_000);

afterAll(() => {
  artifact?.dispose();
});

beforeEach(() => {
  vi.spyOn(NativeExecutionReader.prototype, "checkpoint").mockResolvedValue({
    index: -1,
    executionId: null,
    lastStepIndex: -1,
  });
  vi.spyOn(NativeExecutionReader.prototype, "terminal").mockResolvedValue({ outcome: "success" });
  vi.spyOn(NativeSessionActivityReader.prototype, "activity").mockResolvedValue("idle");
});

afterEach(() => {
  vi.restoreAllMocks();
  tempDirs.cleanup();
});

describe("Layer 4 black-box regressions through LogicalAgentSession over real transport", () => {
  it("P0-7 (claude real child): S1 ack resets awaitingFollowOn so mid-segment S2 never drops result(S1)", async () => {
    const dir = tempDirs.make("alook-p07-claude-");
    const command = writeClaudeCliFixture(dir);
    const inputsFile = join(dir, "inputs.ndjson");
    const { session, events, collecting } = await openRealSession("claude", {
      model: { kind: "default" },
      provider: { kind: "default" },
      mode: "default",
      command,
      environment: { ALOOK_FIXTURE_DIR: dir },
    }, dir);
    try {
      expect(await session.start({ id: "root", kind: "user", text: "root" })).toMatchObject({ status: "accepted" });
      await waitFor(() => expect(readNdjson(inputsFile)).toHaveLength(1));

      writeFileSync(join(dir, "hold-ack"), "1");
      expect(await session.send({ id: "s1", kind: "user", text: "steer 1" })).toMatchObject({ status: "accepted" });
      await waitFor(() => expect(readNdjson(inputsFile)).toHaveLength(2));

      appendControl(dir, { cmd: "complete", index: 0, text: false });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(session.snapshot().state).toBe("working");

      unlinkSync(join(dir, "hold-ack"));
      appendControl(dir, { cmd: "ack", index: 1 });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(await session.send({ id: "s2", kind: "user", text: "steer 2" })).toMatchObject({ status: "accepted" });
      await waitFor(() => expect(readNdjson(inputsFile)).toHaveLength(3));

      appendControl(dir, { cmd: "complete", index: 1 });
      await waitFor(() => expect(completedTurns(events)).toHaveLength(1));
      expect(session.snapshot().state).toBe("idle");

      expect(await session.send({ id: "after", kind: "user", text: "after-p07" })).toMatchObject({
        status: "accepted",
      });
      await waitFor(() => expect(readNdjson(inputsFile)).toHaveLength(4));
      appendControl(dir, { cmd: "complete", index: 3 });
      await waitFor(() => expect(completedTurns(events)).toHaveLength(2));
      expect(assistantTexts(events)).toContain("reply:after-p07");
    } finally {
      await session.stop({ reason: "shutdown", forceAfterMs: 100 });
      await collecting;
    }
  });

  it("P0-8 (claude real child): ownerless error & interrupt return unacked steers and recover", async () => {
    const dir = tempDirs.make("alook-p08-claude-");
    const command = writeClaudeCliFixture(dir);
    const inputsFile = join(dir, "inputs.ndjson");
    const { session, events, collecting } = await openRealSession("claude", {
      model: { kind: "default" },
      provider: { kind: "default" },
      mode: "default",
      command,
      environment: { ALOOK_FIXTURE_DIR: dir },
    }, dir);
    try {
      expect(await session.start({ id: "r1", kind: "user", text: "r1" })).toMatchObject({ status: "accepted" });
      await waitFor(() => expect(readNdjson(inputsFile)).toHaveLength(1));
      writeFileSync(join(dir, "hold-ack"), "1");
      expect(await session.send({ id: "st-err", kind: "user", text: "unacked err" })).toMatchObject({
        status: "accepted",
      });
      await waitFor(() => expect(readNdjson(inputsFile)).toHaveLength(2));
      appendControl(dir, { cmd: "ownerless_error", subtype: "error_max_turns", message: "Reached max turns" });
      await waitFor(() => expect(completedTurns(events)).toHaveLength(1));
      unlinkSync(join(dir, "hold-ack"));
      expect(events).toContainEqual(expect.objectContaining({
        type: "command_returned",
        retryable: true,
        input: expect.objectContaining({ commandId: "st-err" }),
      }));
      expect(completedTurns(events)[0]).toMatchObject({ result: { outcome: "failed" } });

      expect(await session.send({ id: "ok-1", kind: "user", text: "after-p08-err" })).toMatchObject({
        status: "accepted",
      });
      await waitFor(() => expect(readNdjson(inputsFile)).toHaveLength(3));
      appendControl(dir, { cmd: "complete", index: 2 });
      await waitFor(() => expect(completedTurns(events)).toHaveLength(2));
      expect(assistantTexts(events)).toContain("reply:after-p08-err");

      expect(await session.send({ id: "r2", kind: "user", text: "r2" })).toMatchObject({ status: "accepted" });
      await waitFor(() => expect(readNdjson(inputsFile)).toHaveLength(4));
      writeFileSync(join(dir, "hold-ack"), "1");
      writeFileSync(join(dir, "auto-interrupt-ownerless"), "1");
      expect(await session.send({ id: "st-int", kind: "user", text: "unacked int" })).toMatchObject({
        status: "accepted",
      });
      await waitFor(() => expect(readNdjson(inputsFile)).toHaveLength(5));
      expect(await session.interrupt({ requestId: "int-p08", reason: "user" })).toMatchObject({
        status: "accepted",
      });
      await waitFor(() => expect(completedTurns(events)).toHaveLength(3));
      unlinkSync(join(dir, "hold-ack"));
      expect(events).toContainEqual(expect.objectContaining({
        type: "command_returned",
        retryable: true,
        input: expect.objectContaining({ commandId: "st-int" }),
      }));
      expect(completedTurns(events)[2]).toMatchObject({ result: { outcome: "interrupted" } });

      expect(await session.send({ id: "ok-2", kind: "user", text: "after-p08-int" })).toMatchObject({
        status: "accepted",
      });
      await waitFor(() => expect(readNdjson(inputsFile)).toHaveLength(6));
      appendControl(dir, { cmd: "complete", index: 5 });
      await waitFor(() => expect(completedTurns(events)).toHaveLength(4));
      expect(assistantTexts(events)).toContain("reply:after-p08-int");
    } finally {
      await session.stop({ reason: "shutdown", forceAfterMs: 100 });
      await collecting;
    }
  });

  it("P0-9 (cursor real child): settles cleanly when root finishes before steer RPC rejection", async () => {
    const dir = tempDirs.make("alook-p09-cursor-");
    const command = writeAcpCliFixture(dir, "cursor");
    const promptsFile = join(dir, "prompts.ndjson");
    const { session, events, collecting } = await openRealSession("cursor", {
      model: { kind: "default" },
      command,
      environment: { ALOOK_FIXTURE_DIR: dir },
    }, dir);
    try {
      expect(await session.start({ id: "root", kind: "user", text: "root" })).toMatchObject({ status: "accepted" });
      await waitFor(() => expect(readNdjson(promptsFile)).toHaveLength(1));
      expect(await session.send({ id: "st-1", kind: "user", text: "steer" })).toMatchObject({ status: "accepted" });
      await waitFor(() => expect(readNdjson(promptsFile)).toHaveLength(2));

      appendControl(dir, { cmd: "complete_index", index: 0 });
      appendControl(dir, { cmd: "fail_index", index: 1, code: -32603, message: "rejected" });
      await waitFor(() => expect(completedTurns(events)).toHaveLength(1));
      expect(events).toContainEqual(expect.objectContaining({
        type: "command_returned",
        retryable: true,
        input: expect.objectContaining({ commandId: "st-1" }),
      }));
      expect(completedTurns(events)[0]).toMatchObject({ result: { outcome: "success" } });

      expect(await session.send({ id: "after", kind: "user", text: "after-p09" })).toMatchObject({
        status: "accepted",
      });
      await waitFor(() => expect(readNdjson(promptsFile)).toHaveLength(3));
      appendControl(dir, { cmd: "complete_index", index: 2 });
      await waitFor(() => expect(completedTurns(events)).toHaveLength(2));
      expect(assistantTexts(events)).toContain("reply:after-p09");
    } finally {
      await session.stop({ reason: "shutdown", forceAfterMs: 100 });
      await collecting;
    }
  });

  it("P0-10a (pi-durable real IPC): settles root on ConversationIdle steer race and completes next turn", async () => {
    const dir = tempDirs.make("alook-p010a-pidurable-");
    const entryPath = writePiDurableSdkFixture(dir);
    const submitsFile = join(dir, "submits.ndjson");
    const driver = new artifact.OptionalSdkDriver(
      "pi-durable",
      "@earendil-works/pi-durable",
      artifact.piDurableWorker,
      () => ({ entry: entryPath, version: "fixture" }),
      { kind: "native" },
    );
    const { session, events, collecting } = await openRealSession("pi-durable", {
      model: { kind: "named", name: "openai/gpt" },
      provider: { kind: "default" },
    }, dir, { adapterOverride: driver });
    try {
      expect(await session.start({ id: "r1", kind: "user", text: "root" })).toMatchObject({ status: "accepted" });
      await waitFor(() => expect(readNdjson(submitsFile)).toHaveLength(1));

      writeFileSync(join(dir, "race-complete-then-idle"), "1");
      const steerReceipt = await session.send({ id: "st-1", kind: "user", text: "late", delivery: "steer_only" });
      expect(steerReceipt.status).toBe("rejected");
      await waitFor(() => expect(completedTurns(events)).toHaveLength(1));
      expect(session.snapshot().state).toBe("idle");

      expect(await session.send({ id: "after", kind: "user", text: "after-p010a" })).toMatchObject({
        status: "accepted",
      });
      await waitFor(() => expect(readNdjson(submitsFile)).toHaveLength(3));
      appendControl(dir, { cmd: "complete" });
      await waitFor(() => expect(completedTurns(events)).toHaveLength(2));
      expect(assistantTexts(events)).toContain("reply:after-p010a");
    } finally {
      await session.stop({ reason: "shutdown", forceAfterMs: 100 });
      await collecting;
    }
  });

  it("P0-10b (copilot real IPC): guards stale pre-ack idle, drains unobserved steer, rejects active.idle", async () => {
    const dir = tempDirs.make("alook-p010b-copilot-");
    const entryPath = writeCopilotSdkFixture(dir);
    const sendsFile = join(dir, "sends.ndjson");
    const driver = new artifact.OptionalSdkDriver(
      "copilot",
      "@github/copilot-sdk",
      artifact.copilotWorker,
      () => ({ entry: entryPath, version: "fixture" }),
      { kind: "native" },
    );
    const { session, events, collecting } = await openRealSession("copilot", {
      model: { kind: "default" },
    }, dir, { adapterOverride: driver });
    try {
      // Sub-case 1 (P1-1): stale session.idle BEFORE user.message must NOT prematurely end fresh root turn!
      writeFileSync(join(dir, "stale-idle-before-ack"), "1");
      expect(await session.start({ id: "r1", kind: "user", text: "root 1" })).toMatchObject({ status: "accepted" });
      await waitFor(() => expect(readNdjson(sendsFile)).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(session.snapshot().state).toBe("working");
      expect(completedTurns(events)).toHaveLength(0);

      // Sub-case 2: unobserved busy steer when real session.idle arrives -> retryable command_returned + turn_end.
      writeFileSync(join(dir, "skip-next-ack"), "1");
      expect(await session.send({ id: "st-unacked", kind: "user", text: "unacked" })).toMatchObject({
        status: "accepted",
      });
      await waitFor(() => expect(readNdjson(sendsFile)).toHaveLength(2));
      appendControl(dir, { cmd: "complete" });
      await waitFor(() => expect(completedTurns(events)).toHaveLength(1));
      expect(events).toContainEqual(expect.objectContaining({
        type: "command_returned",
        retryable: true,
        input: expect.objectContaining({ commandId: "st-unacked" }),
      }));

      // Sub-case 3: busy send throws after session.idle -> root still completes cleanly to idle!
      expect(await session.send({ id: "r2", kind: "user", text: "root 2" })).toMatchObject({ status: "accepted" });
      await waitFor(() => expect(readNdjson(sendsFile)).toHaveLength(3));
      writeFileSync(join(dir, "idle-then-throw-busy"), "1");
      const throwReceipt = await session.send({
        id: "st-throw",
        kind: "user",
        text: "throw-after-idle",
        delivery: "steer_only",
      });
      expect(throwReceipt.status).toBe("rejected");
      await waitFor(() => expect(completedTurns(events)).toHaveLength(2));
      expect(session.snapshot().state).toBe("idle");

      // Sub-case 4 (P1-2): hit active.idle === true over real IPC while an in-flight steer holds root!
      const ipcDir = tempDirs.make("alook-p010b-cop-ipc-");
      const ipcEntry = writeCopilotSdkFixture(ipcDir);
      const ipcDriver = new artifact.OptionalSdkDriver(
        "copilot",
        "@github/copilot-sdk",
        artifact.copilotWorker,
        () => ({ entry: ipcEntry, version: "fixture" }),
        { kind: "native" },
      );
      const ipcLane = await ipcDriver.openLane({
        backend: "copilot",
        agentId: "a1",
        launchId: "p010b-ipc",
        workingDirectory: ipcDir,
        standingPrompt: "",
        prompt: "r3",
        prepared: EMPTY_PREPARED,
        config: { runtimeConfig: { model: { kind: "default" } } },
      });
      const ipcEvents: AdapterEvent[] = [];
      ipcLane.on("runtime_event", (ev) => ipcEvents.push(ev));
      try {
        await ipcLane.start({ text: "r3", terminalOwner: "cop:r3" });
        writeFileSync(join(ipcDir, "hold-busy-after-idle"), "1");
        const heldBusy = ipcLane.send({ text: "held-busy", mode: "busy" });
        await waitFor(() => expect(readNdjson(join(ipcDir, "sends.ndjson"))).toHaveLength(2));
        expect(await ipcLane.send({ text: "after-active-idle", mode: "busy" })).toEqual({
          ok: false,
          reason: "runtime_busy",
        });
        appendControl(ipcDir, { cmd: "release_busy" });
        await heldBusy;
        await waitFor(() => expect(ipcEvents.filter((e) => e.kind === "turn_end")).toHaveLength(1));
      } finally {
        await ipcLane.stop({ forceAfterMs: 100 });
      }

      // Subsequent prompt on main LogicalAgentSession must complete with assistant output.
      expect(await session.send({ id: "after", kind: "user", text: "after-p010b" })).toMatchObject({
        status: "accepted",
      });
      await waitFor(() => expect(readNdjson(sendsFile)).toHaveLength(5));
      appendControl(dir, { cmd: "complete" });
      await waitFor(() => expect(completedTurns(events)).toHaveLength(3));
      expect(assistantTexts(events)).toContain("reply:after-p010b");
    } finally {
      await session.stop({ reason: "shutdown", forceAfterMs: 100 });
      await collecting;
    }
  });

  it("P0-10c (qoder real IPC): settles started->cancelled, emits compaction_finished, recovers", async () => {
    const dir = tempDirs.make("alook-p010c-qoder-");
    const entryPath = writeQoderSdkFixture(dir);
    const msgsFile = join(dir, "qoder-msgs.ndjson");
    const driver = new artifact.OptionalSdkDriver(
      "qoder",
      "@qoder-ai/qoder-agent-sdk",
      artifact.qoderWorker,
      () => ({ entry: entryPath, version: "fixture" }),
      { kind: "native" },
    );
    const { session, events, collecting } = await openRealSession("qoder", {
      model: { kind: "default" },
    }, dir, { adapterOverride: driver });
    try {
      expect(await session.start({ id: "q1", kind: "user", text: "cancel me" })).toMatchObject({
        status: "accepted",
      });
      await waitFor(() => expect(readNdjson(msgsFile)).toHaveLength(1));
      appendControl(dir, { cmd: "idle_noise" });
      appendControl(dir, { cmd: "start_and_cancel_last" });
      await waitFor(() => expect(completedTurns(events)).toHaveLength(1));
      expect(completedTurns(events)[0]).toMatchObject({ result: { outcome: "interrupted" } });
      expect(events).toContainEqual(expect.objectContaining({ type: "compaction_started" }));
      expect(events).toContainEqual(expect.objectContaining({ type: "compaction_finished" }));
      expect(session.snapshot().state).toBe("idle");

      expect(await session.send({ id: "after", kind: "user", text: "after-p010c" })).toMatchObject({
        status: "accepted",
      });
      await waitFor(() => expect(readNdjson(msgsFile)).toHaveLength(2));
      appendControl(dir, { cmd: "complete_all" });
      await waitFor(() => expect(completedTurns(events)).toHaveLength(2));
      expect(assistantTexts(events)).toContain("reply:after-p010c");
    } finally {
      await session.stop({ reason: "shutdown", forceAfterMs: 100 });
      await collecting;
    }
  });

  it("P0-11 (agy real child): ignores IsDaemon tools, guards stale SQLite idle, resets unownedContent", async () => {
    const dir = tempDirs.make("alook-p011-agy-");
    const command = writeAcpCliFixture(dir, "agy");
    const promptsFile = join(dir, "prompts.ndjson");
    let activityStatus: "running" | "idle" | "unknown" = "idle";
    const pollGates: Array<{
      entered: ReturnType<typeof deferred<void>>;
      gate: ReturnType<typeof deferred<"idle">>;
    }> = [];
    vi.spyOn(NativeSessionActivityReader.prototype, "activity").mockImplementation(async () => {
      const next = pollGates.shift();
      if (next) {
        next.entered.resolve();
        return next.gate.promise;
      }
      return activityStatus;
    });
    const { session, events, collecting } = await openRealSession("agy", {
      model: { kind: "default" },
      command,
      environment: { ALOOK_FIXTURE_DIR: dir },
    }, dir, { adapterOverride: createAgyRealDriver(10) });
    try {
      expect(await session.start({ id: "t1", kind: "user", text: "start daemon" })).toMatchObject({
        status: "accepted",
      });
      await waitFor(() => expect(readNdjson(promptsFile)).toHaveLength(1));
      appendControl(dir, {
        cmd: "update",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "daemon-1",
          title: "run_command",
          status: "in_progress",
          rawInput: { CommandLine: "next dev", IsDaemon: true },
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      appendControl(dir, { cmd: "complete_index", index: 0 });
      await waitFor(() => expect(completedTurns(events)).toHaveLength(1));

      expect(await session.send({ id: "t2", kind: "user", text: "turn-2" })).toMatchObject({ status: "accepted" });
      await waitFor(() => expect(readNdjson(promptsFile)).toHaveLength(2));
      appendControl(dir, { cmd: "complete_index", index: 1 });
      await waitFor(() => expect(completedTurns(events)).toHaveLength(2));
      expect(completedTurns(events)[1]).toMatchObject({ result: { outcome: "success" } });
      expect(assistantTexts(events)).toContain("reply:turn-2");

      const stalePoll = { entered: deferred<void>(), gate: deferred<"idle">() };
      const freshPoll = { entered: deferred<void>(), gate: deferred<"idle">() };
      pollGates.push(stalePoll, freshPoll);
      await stalePoll.entered.promise;

      appendControl(dir, {
        cmd: "update",
        update: { sessionUpdate: "tool_call", toolCallId: "outside-1", title: "run_command", status: "in_progress" },
      });
      await waitFor(() => expect(session.snapshot().activity?.status).toBe("running"));
      appendControl(dir, {
        cmd: "update",
        update: { sessionUpdate: "tool_call_update", toolCallId: "outside-1", status: "completed" },
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      stalePoll.gate.resolve("idle");
      await freshPoll.entered.promise;
      expect(await session.send({ id: "t3", kind: "user", text: "while-unowned" })).toMatchObject({
        status: "accepted",
      });
      await waitFor(() => expect(readNdjson(promptsFile)).toHaveLength(3));
      appendControl(dir, { cmd: "complete_index", index: 2 });
      await waitFor(() => expect(completedTurns(events)).toHaveLength(3));
      expect(completedTurns(events)[2]).toMatchObject({ result: { outcome: "unknown" } });

      activityStatus = "idle";
      freshPoll.gate.resolve("idle");
      await waitFor(() => expect(session.snapshot().activity?.status).toBe("idle"));
      expect(await session.send({ id: "after", kind: "user", text: "after-p011" })).toMatchObject({
        status: "accepted",
      });
      await waitFor(() => expect(readNdjson(promptsFile)).toHaveLength(4));
      appendControl(dir, { cmd: "complete_index", index: 3 });
      await waitFor(() => expect(completedTurns(events)).toHaveLength(4));
      expect(completedTurns(events)[3]).toMatchObject({ result: { outcome: "success" } });
      expect(assistantTexts(events)).toContain("reply:after-p011");
    } finally {
      await session.stop({ reason: "shutdown", forceAfterMs: 100 });
      await collecting;
    }
  });

  it("P1-8 (codex-cli real child): runtime_busy before turn/started and scoped interrupt RPC error", async () => {
    const laneDir = tempDirs.make("alook-p18-codex-lane-");
    const laneCmd = writeCodexCliFixture(laneDir, "codex-cli");
    writeFileSync(join(laneDir, "hold-turn-started"), "1");
    const codexDriver = new CodexDriver("codex-cli");
    const lane = await codexDriver.openLane({
      backend: "codex-cli",
      agentId: "a1",
      launchId: "p18-lane",
      workingDirectory: laneDir,
      standingPrompt: "",
      prompt: "root",
      prepared: EMPTY_PREPARED,
      config: {
        runtimeConfig: {
          model: { kind: "default" },
          mode: "default",
          command: laneCmd,
          environment: { ALOOK_FIXTURE_DIR: laneDir },
        },
      },
    });
    try {
      const starting = lane.start({ text: "root" });
      await waitFor(() => expect(readNdjson(join(laneDir, "held.ndjson"))).toHaveLength(1));
      expect(await lane.send({ text: "early steer", mode: "busy", sessionId: "codex-cli-real-th" })).toMatchObject({
        ok: false,
        reason: "runtime_busy",
      });
      unlinkSync(join(laneDir, "hold-turn-started"));
      appendControl(laneDir, { cmd: "emit_turn_started" });
      await expect(starting).resolves.toMatchObject({ ok: true });
      appendControl(laneDir, { cmd: "complete" });
    } finally {
      await lane.stop({ forceAfterMs: 100 });
    }

    const dir = tempDirs.make("alook-p18-codex-");
    const command = writeCodexCliFixture(dir, "codex-cli");
    const turnsFile = join(dir, "turns.ndjson");
    const { session, events, collecting } = await openRealSession("codex-cli", {
      model: { kind: "default" },
      mode: "default",
      command,
      environment: { ALOOK_FIXTURE_DIR: dir },
    }, dir);
    try {
      expect(await session.start({ id: "t1", kind: "user", text: "turn 1" })).toMatchObject({ status: "accepted" });
      await waitFor(() => expect(readNdjson(turnsFile)).toHaveLength(1));

      writeFileSync(join(dir, "reject-next-interrupt"), "1");
      expect(await session.interrupt({ requestId: "int-1", reason: "user" })).toMatchObject({ status: "accepted" });
      await waitFor(() => expect(events).toContainEqual(expect.objectContaining({
        type: "diagnostic",
        severity: "warning",
        message: expect.stringContaining("turn already finished"),
      })));
      expect(events.some((e) => e.type === "session_failed")).toBe(false);

      expect(await session.interrupt({ requestId: "int-2", reason: "user" })).toMatchObject({ status: "accepted" });
      appendControl(dir, { cmd: "complete" });
      await waitFor(() => expect(completedTurns(events)).toHaveLength(1));
      expect(completedTurns(events)[0]).toMatchObject({ result: { outcome: "interrupted" } });
      expect(events.filter((e) => e.type === "diagnostic" && e.severity === "error")).toEqual([]);

      expect(await session.send({ id: "t2", kind: "user", text: "after-p18" })).toMatchObject({ status: "accepted" });
      await waitFor(() => expect(readNdjson(turnsFile)).toHaveLength(2));
      appendControl(dir, { cmd: "complete" });
      await waitFor(() => expect(completedTurns(events)).toHaveLength(2));
      expect(assistantTexts(events)).toContain("reply:after-p18");
    } finally {
      await session.stop({ reason: "shutdown", forceAfterMs: 100 });
      await collecting;
    }
  });

  it("P1-9a (pi SdkLane via LogicalAgentSession): serializes busy steer, guards failed idle, recovers", async () => {
    const dir = tempDirs.make("alook-p19a-pi-");
    const order: string[] = [];
    let isStreaming = true;
    let throwNextPrompt = false;
    let emitVendorEvent: ((events: AdapterEvent[]) => void) | undefined;
    const handle: VendorSessionHandle & { isStreaming: boolean } = {
      get isStreaming() { return isStreaming; },
      prompt: (text: string) => {
        order.push(`prompt:${text}`);
        if (throwNextPrompt) {
          throwNextPrompt = false;
          throw new Error("sync boom");
        }
        isStreaming = true;
        return new Promise<void>((resolve) => {
          setTimeout(() => {
            emitVendorEvent?.([{ kind: "assistant_message_completed", text: `reply:${text}` }]);
            isStreaming = false;
            resolve();
          }, 25);
        });
      },
      steer: async (text: string) => { order.push(`steer:${text}`); },
      abort: async () => {},
      dispose: async () => {},
    };
    vi.spyOn(PiDriver.prototype, "openLane").mockImplementation(async () => {
      const lane = new SdkLane(handle, "pi-p19", { terminalOnPromptSettled: true });
      emitVendorEvent = (events) => lane.emitEvents(events);
      return lane;
    });
    const { session, events, collecting } = await openRealSession("pi", {
      model: { kind: "default" },
      provider: { kind: "default" },
    }, dir);
    try {
      const startP = session.start({ id: "t1", kind: "user", text: "first" });
      await new Promise((resolve) => setTimeout(resolve, 15));
      isStreaming = false;
      expect(await startP).toMatchObject({ status: "accepted" });
      expect(await session.send({ id: "st-1", kind: "user", text: "second" })).toMatchObject({ status: "accepted" });
      await waitFor(() => expect(completedTurns(events)).toHaveLength(1));
      expect(order).toEqual(["prompt:first", "steer:second"]);

      throwNextPrompt = true;
      expect(await session.send({ id: "t2", kind: "user", text: "boom" })).toMatchObject({ status: "accepted" });
      await waitFor(() => expect(completedTurns(events)).toHaveLength(2));
      expect(completedTurns(events)[1]).toMatchObject({ result: { outcome: "failed" } });

      expect(await session.send({ id: "t3", kind: "user", text: "after-pi-err" })).toMatchObject({
        status: "accepted",
      });
      await waitFor(() => expect(completedTurns(events)).toHaveLength(3));
      expect(assistantTexts(events)).toContain("reply:after-pi-err");
    } finally {
      await session.stop({ reason: "shutdown", forceAfterMs: 100 });
      await collecting;
    }

    // P2-3: a busy steer queued behind a failed dispatchIdlePrompt must return runtime_busy (never call steer).
    const steerSpy = vi.fn(async () => {});
    const failedLane = new SdkLane({
      isStreaming: false,
      prompt: () => { throw new Error("sync fail"); },
      steer: steerSpy,
    }, "pi-p23");
    await failedLane.send({ text: "boom", mode: "idle" });
    expect(await failedLane.send({ text: "stale steer", mode: "busy" })).toMatchObject({
      ok: false,
      reason: "runtime_busy",
    });
    expect(steerSpy).not.toHaveBeenCalled();
  });

  it("P1-9b (cursor-sdk real IPC): catches active.steer() throw as runtime_busy and completes next turn", async () => {
    const dir = tempDirs.make("alook-p19b-csdk-");
    const entryPath = writeCursorSdkFixture(dir);
    const sendsFile = join(dir, "csdk-sends.ndjson");
    const driver = new artifact.OptionalSdkDriver(
      "cursor-sdk",
      "@cursor/sdk",
      artifact.cursorSdkWorker,
      () => ({ entry: entryPath, version: "fixture" }),
    );
    const { session, events, collecting } = await openRealSession("cursor-sdk", {
      model: { kind: "named", name: "m1" },
    }, dir, { adapterOverride: driver });
    try {
      expect(await session.start({ id: "r1", kind: "user", text: "root" })).toMatchObject({ status: "accepted" });
      await waitFor(() => expect(readNdjson(sendsFile)).toHaveLength(1));

      writeFileSync(join(dir, "throw-next-steer"), "1");
      expect(await session.send({ id: "st-1", kind: "user", text: "steer" })).toEqual({
        status: "queued",
        reason: "runtime_busy",
        commandId: "st-1",
      });
      expect(events.some((e) => e.type === "session_failed")).toBe(false);

      appendControl(dir, { cmd: "complete" });
      await waitFor(() => expect(completedTurns(events)).toHaveLength(1));
      await waitFor(() => expect(readNdjson(sendsFile)).toHaveLength(2));
      appendControl(dir, { cmd: "complete" });
      await waitFor(() => expect(completedTurns(events)).toHaveLength(2));

      expect(await session.send({ id: "after", kind: "user", text: "after-csdk" })).toMatchObject({
        status: "accepted",
      });
      await waitFor(() => expect(readNdjson(sendsFile)).toHaveLength(3));
      appendControl(dir, { cmd: "complete" });
      await waitFor(() => expect(completedTurns(events)).toHaveLength(3));
      expect(assistantTexts(events)).toContain("reply:after-csdk");
    } finally {
      await session.stop({ reason: "shutdown", forceAfterMs: 100 });
      await collecting;
    }
  });

  it("OpenCode real HTTP+SSE: HTTP 409 on busy steer returns runtime_busy instead of killing session", async () => {
    const dir = tempDirs.make("alook-p19c-opencode-");
    const { session, events, collecting, server, cleanup } = await startOpenCodeHarness(dir);
    try {
      expect(await session.start({ id: "r1", kind: "user", text: "root" })).toMatchObject({ status: "accepted" });
      server.rejectNextSteer409 = true;
      expect(await session.send({ id: "st-409", kind: "user", text: "steer-409" })).toEqual({
        status: "queued",
        reason: "runtime_busy",
        commandId: "st-409",
      });
      expect(events.some((e) => e.type === "session_failed")).toBe(false);

      server.completeTurn("reply:root");
      await waitFor(() => expect(completedTurns(events)).toHaveLength(1));
      await waitFor(() => expect(session.snapshot()).toMatchObject({
        state: "working",
        activeTurn: { commandIds: ["st-409"] },
      }));
      server.completeTurn("reply:steer-409");
      await waitFor(() => expect(completedTurns(events)).toHaveLength(2));
      expect(assistantTexts(events)).toContain("reply:steer-409");
    } finally {
      await session.stop({ reason: "shutdown", forceAfterMs: 100 });
      await collecting;
      await cleanup();
    }
  });
});
