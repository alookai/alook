import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  BackendCapabilities,
  BuiltinBackendId,
  BuiltinBackendSpecs,
  ConfigOf,
} from "../contract.js";
import type {
  AdapterEvent,
  BackendAdapter,
  VendorSessionHandle,
} from "../internal/adapter.js";
import { createBuiltinAgentDriverRegistry } from "../registry.js";
import { runAdapterLivenessConformance, type AdapterLivenessFixture } from "./conformance.js";
import { buildSdkWorkerArtifact } from "./sdk-worker-artifact.spec.js";
import {
  appendControl,
  createAgyRealDriver,
  createTempDirTracker,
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
} from "./liveness-child-fixtures.spec.js";
import { NativeExecutionReader, NativeSessionActivityReader } from "../adapters/agy/execution.js";
import { PiDriver } from "../adapters/pi/index.js";
import { SdkLane } from "../controller/sdk-host.js";

const registry = createBuiltinAgentDriverRegistry();
const tempDirs = createTempDirTracker();
let artifact: Awaited<ReturnType<typeof buildSdkWorkerArtifact>>;

beforeAll(async () => {
  artifact = await buildSdkWorkerArtifact();
}, 45_000);

afterAll(() => {
  artifact?.dispose();
});

async function createRealAcpFixture<Id extends "agy" | "cursor" | "devin" | "grok">(
  backend: Id,
): Promise<AdapterLivenessFixture<BuiltinBackendSpecs, Id>> {
  const dir = tempDirs.make(`alook-liveness-${backend}-`);
  const command = writeAcpCliFixture(dir, backend);
  const promptsFile = join(dir, "prompts.ndjson");
  let activityStatus: "running" | "idle" | "unknown" = "idle";
  if (backend === "agy") {
    vi.spyOn(NativeSessionActivityReader.prototype, "activity").mockImplementation(async () => activityStatus);
  }
  const adapterOverride = backend === "agy"
    ? (createAgyRealDriver(10) as unknown as BackendAdapter<Id, ConfigOf<BuiltinBackendSpecs, Id>>)
    : undefined;

  const { session, capabilities } = await openRealSession(
    backend,
    {
      model: { kind: "default" },
      command,
      environment: { ALOOK_FIXTURE_DIR: dir },
    } as ConfigOf<BuiltinBackendSpecs, Id>,
    dir,
    { adapterOverride, collectEvents: false },
  );

  let handledPrompts = 0;
  const waitForPromptCount = async (minCount: number) => {
    await waitFor(() => expect(readNdjson(promptsFile).length).toBeGreaterThanOrEqual(minCount));
  };
  const completeAll = async (expectedInputs = 1) => {
    await waitForPromptCount(handledPrompts + expectedInputs);
    appendControl(dir, { cmd: "complete_all" });
    handledPrompts = readNdjson(promptsFile).length;
  };

  return {
    session,
    capabilities,
    completeActiveTurn: completeAll,
    async exerciseBusySteerRejection(steerCommandId) {
      await waitForPromptCount(handledPrompts + 1);
      const receipt = await session.send({ id: steerCommandId, kind: "user", text: "busy steer" });
      if (capabilities.midTurnDelivery === "steer") {
        await waitForPromptCount(handledPrompts + 2);
        const steerIndex = readNdjson(promptsFile).length - 1;
        appendControl(dir, { cmd: "fail_index", index: steerIndex, code: -32603, message: "busy rejected" });
      }
      return receipt;
    },
    async exerciseTerminalRace() {
      const before = readNdjson(promptsFile).length;
      const receipt = await session.send({ id: "race-root", kind: "user", text: "race root" });
      expect(receipt.status).toBe("accepted");
      await waitForPromptCount(before + 1);
      if (capabilities.midTurnDelivery === "steer") {
        const steer = await session.send({ id: "race-steer", kind: "user", text: "race steer" });
        expect(steer.status).toBe("accepted");
        await waitForPromptCount(before + 2);
        appendControl(dir, { cmd: "complete_index", index: before + 1 });
        await new Promise((resolve) => setTimeout(resolve, 25));
        expect(session.snapshot().state).toBe("working");
        appendControl(dir, { cmd: "complete_index", index: before });
        handledPrompts = before + 2;
        return;
      }
      await completeAll();
    },
    async emitPostTurnIdleNoise() {
      if (backend === "agy") {
        activityStatus = "running";
        appendControl(dir, {
          cmd: "update",
          update: { sessionUpdate: "tool_call", toolCallId: "bg-1", title: "run_command", status: "in_progress" },
        });
        await waitFor(() => expect(session.snapshot().activity?.status).toBe("running"));
        appendControl(dir, {
          cmd: "update",
          update: { sessionUpdate: "tool_call_update", toolCallId: "bg-1", status: "completed" },
        });
        activityStatus = "idle";
        await waitFor(() => expect(session.snapshot().activity?.status).toBe("idle"));
        return;
      }
      appendControl(dir, { cmd: "update", update: { sessionUpdate: "plan" } });
      await new Promise((resolve) => setTimeout(resolve, 25));
    },
    async cleanup() {},
  };
}

async function createRealClaudeFixture(): Promise<AdapterLivenessFixture<BuiltinBackendSpecs, "claude">> {
  const dir = tempDirs.make("alook-liveness-claude-");
  const command = writeClaudeCliFixture(dir);
  const inputsFile = join(dir, "inputs.ndjson");
  const { session, capabilities } = await openRealSession(
    "claude",
    {
      model: { kind: "default" },
      provider: { kind: "default" },
      mode: "default",
      command,
      environment: { ALOOK_FIXTURE_DIR: dir },
    },
    dir,
    { collectEvents: false },
  );

  let handledInputs = 0;
  const waitForInputs = async (count: number) => {
    await waitFor(() => expect(readNdjson(inputsFile).length).toBeGreaterThanOrEqual(count));
  };

  return {
    session,
    capabilities,
    busySteerInterruptsRoot: true,
    async completeActiveTurn(expectedInputs = 1) {
      const rootIndex = handledInputs;
      await waitForInputs(rootIndex + expectedInputs);
      handledInputs = readNdjson(inputsFile).length;
      appendControl(dir, { cmd: "complete", index: rootIndex });
    },
    async exerciseBusySteerRejection(steerCommandId) {
      await waitForInputs(1);
      writeFileSync(join(dir, "hold-ack"), "1");
      writeFileSync(join(dir, "auto-interrupt-ownerless"), "1");
      const receipt = await session.send({ id: steerCommandId, kind: "user", text: "unacked steer" });
      await waitForInputs(2);
      handledInputs = 2;
      const interrupted = await session.interrupt({ requestId: "int-1", reason: "user" });
      expect(interrupted.status).toBe("accepted");
      await waitFor(() => expect(readNdjson(join(dir, "interrupts.ndjson")).length).toBeGreaterThanOrEqual(1));
      unlinkSync(join(dir, "hold-ack"));
      return receipt;
    },
    async exerciseTerminalRace() {
      const before = readNdjson(inputsFile).length;
      expect(await session.send({ id: "claude-p07-root", kind: "user", text: "p07 root" })).toMatchObject({
        status: "accepted",
      });
      await waitForInputs(before + 1);
      writeFileSync(join(dir, "hold-ack"), "1");
      expect(await session.send({ id: "claude-p07-s1", kind: "user", text: "p07 s1" })).toMatchObject({
        status: "accepted",
      });
      await waitForInputs(before + 2);
      appendControl(dir, { cmd: "complete", index: before, text: false });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(session.snapshot().state).toBe("working");
      unlinkSync(join(dir, "hold-ack"));
      appendControl(dir, { cmd: "ack", index: before + 1 });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(await session.send({ id: "claude-p07-s2", kind: "user", text: "p07 s2" })).toMatchObject({
        status: "accepted",
      });
      await waitForInputs(before + 3);
      handledInputs = before + 3;
      appendControl(dir, { cmd: "complete", index: before + 1 });
    },
    async emitPostTurnIdleNoise() {
      appendControl(dir, { cmd: "idle_noise" });
      await new Promise((resolve) => setTimeout(resolve, 25));
    },
    async cleanup() {},
  };
}

async function createRealCodexFixture<Id extends "codex-app" | "codex-cli">(
  backend: Id,
): Promise<AdapterLivenessFixture<BuiltinBackendSpecs, Id>> {
  const dir = tempDirs.make(`alook-liveness-${backend}-`);
  const command = writeCodexCliFixture(dir, backend);
  const turnsFile = join(dir, "turns.ndjson");
  const { session, capabilities } = await openRealSession(
    backend,
    {
      model: { kind: "default" },
      mode: "default",
      command,
      environment: { ALOOK_FIXTURE_DIR: dir },
    } as ConfigOf<BuiltinBackendSpecs, Id>,
    dir,
    { collectEvents: false },
  );

  let completedTurns = 0;
  const completeTurn = async () => {
    await waitFor(() => expect(readNdjson(turnsFile).length).toBeGreaterThan(completedTurns));
    completedTurns += 1;
    appendControl(dir, { cmd: "complete" });
  };

  return {
    session,
    capabilities,
    completeActiveTurn: completeTurn,
    async exerciseBusySteerRejection(steerCommandId) {
      await waitFor(() => expect(readNdjson(turnsFile).length).toBeGreaterThan(completedTurns));
      writeFileSync(join(dir, "reject-next-steer"), "1");
      return session.send({ id: steerCommandId, kind: "user", text: "steer reject" });
    },
    async exerciseTerminalRace() {
      expect(await session.send({ id: "codex-race", kind: "user", text: "race" })).toMatchObject({
        status: "accepted",
      });
      expect(await session.send({ id: "codex-race-steer", kind: "user", text: "steer" })).toMatchObject({
        status: "accepted",
      });
      await completeTurn();
    },
    async emitPostTurnIdleNoise() {
      appendControl(dir, { cmd: "idle_noise" });
      await new Promise((resolve) => setTimeout(resolve, 25));
    },
    async cleanup() {},
  };
}

async function createRealOpenCodeFixture(): Promise<AdapterLivenessFixture<BuiltinBackendSpecs, "opencode">> {
  const dir = tempDirs.make("alook-liveness-opencode-");
  const { session, capabilities, server, cleanup } = await startOpenCodeHarness(dir, false);
  return {
    session,
    capabilities,
    expectBusySteerQueued: true,
    async completeActiveTurn() {
      server.completeTurn();
    },
    async exerciseBusySteerRejection(steerCommandId) {
      server.rejectNextSteer409 = true;
      return session.send({ id: steerCommandId, kind: "user", text: "http-409-steer" });
    },
    async exerciseTerminalRace() {
      expect(await session.send({ id: "oc-race", kind: "user", text: "race" })).toMatchObject({ status: "accepted" });
      expect(await session.send({ id: "oc-race-steer", kind: "user", text: "steer" })).toMatchObject({
        status: "accepted",
      });
      server.completeTurn("reply:race+steer");
    },
    async emitPostTurnIdleNoise() {
      server.emitIdleNoise();
      await new Promise((resolve) => setTimeout(resolve, 25));
    },
    cleanup,
  };
}

async function createRealPiFixture(): Promise<AdapterLivenessFixture<BuiltinBackendSpecs, "pi">> {
  const dir = tempDirs.make("alook-liveness-pi-");
  const promptResolvers: Array<{ text: string; resolve: () => void }> = [];
  let failSteerOnce = false;
  let emitVendorEvent: ((events: AdapterEvent[]) => void) | undefined;
  const handle: VendorSessionHandle & { isStreaming: boolean } = {
    isStreaming: false,
    prompt: vi.fn((text: string) => {
      handle.isStreaming = true;
      return new Promise<void>((resolve) => {
        promptResolvers.push({ text, resolve });
      });
    }),
    steer: vi.fn(async () => {
      if (failSteerOnce) {
        failSteerOnce = false;
        throw new Error("pi steer busy");
      }
    }),
    abort: vi.fn(async () => {}),
    dispose: vi.fn(async () => {}),
  };
  vi.spyOn(PiDriver.prototype, "openLane").mockImplementation(async () => {
    const lane = new SdkLane(handle, "pi-real-s1", { terminalOnPromptSettled: true });
    emitVendorEvent = (events) => lane.emitEvents(events);
    return lane;
  });
  const { session, capabilities } = await openRealSession(
    "pi",
    { model: { kind: "default" }, provider: { kind: "default" } },
    dir,
    { collectEvents: false },
  );

  const completeTurn = async () => {
    await waitFor(() => expect(promptResolvers.length).toBeGreaterThan(0));
    const entry = promptResolvers.shift()!;
    emitVendorEvent?.([{ kind: "assistant_message_completed", text: `reply:${entry.text}` }]);
    handle.isStreaming = false;
    entry.resolve();
  };

  return {
    session,
    capabilities,
    expectBusySteerQueued: true,
    completeActiveTurn: completeTurn,
    async exerciseBusySteerRejection(steerCommandId) {
      failSteerOnce = true;
      return session.send({ id: steerCommandId, kind: "user", text: "steer fail" });
    },
    async exerciseTerminalRace() {
      expect(await session.send({ id: "pi-race", kind: "user", text: "race" })).toMatchObject({ status: "accepted" });
      expect(await session.send({ id: "pi-race-steer", kind: "user", text: "steer" })).toMatchObject({
        status: "accepted",
      });
      await completeTurn();
    },
    async emitPostTurnIdleNoise() {
      emitVendorEvent?.([
        { kind: "internal_progress", source: "pi", itemType: "bg" },
        { kind: "compaction_started" },
      ]);
      await new Promise((resolve) => setTimeout(resolve, 15));
    },
    async cleanup() {},
  };
}

async function createRealPiDurableFixture(): Promise<AdapterLivenessFixture<BuiltinBackendSpecs, "pi-durable">> {
  const dir = tempDirs.make("alook-liveness-pidurable-");
  const entryPath = writePiDurableSdkFixture(dir);
  const adapter = new artifact.OptionalSdkDriver(
    "pi-durable",
    "@earendil-works/pi-durable",
    artifact.piDurableWorker,
    () => ({ entry: entryPath, version: "fixture" }),
    { kind: "native" },
  );
  const { session, capabilities } = await openRealSession(
    "pi-durable",
    { model: { kind: "named", name: "openai/gpt" }, provider: { kind: "default" } },
    dir,
    { adapterOverride: adapter, collectEvents: false },
  );
  const submitsFile = join(dir, "submits.ndjson");
  const waitSubmits = (count: number) => waitFor(
    () => expect(readNdjson(submitsFile).length).toBeGreaterThanOrEqual(count),
  );

  return {
    session,
    capabilities,
    expectBusySteerQueued: true,
    async completeActiveTurn() {
      appendControl(dir, { cmd: "complete" });
    },
    async exerciseBusySteerRejection(steerCommandId) {
      await waitSubmits(1);
      writeFileSync(join(dir, "reject-next-busy"), "1");
      return session.send({ id: steerCommandId, kind: "user", text: "steer idle reject" });
    },
    async exerciseTerminalRace() {
      const before = readNdjson(submitsFile).length;
      expect(await session.send({ id: "pd-race", kind: "user", text: "race" })).toMatchObject({ status: "accepted" });
      await waitSubmits(before + 1);
      writeFileSync(join(dir, "race-complete-then-idle"), "1");
      const steer = await session.send({ id: "pd-race-steer", kind: "user", text: "late", delivery: "steer_only" });
      expect(steer.status).toBe("rejected");
    },
    async emitPostTurnIdleNoise() {
      appendControl(dir, { cmd: "idle_noise" });
      await new Promise((resolve) => setTimeout(resolve, 25));
    },
    async cleanup() {},
  };
}

async function createRealCopilotFixture(): Promise<AdapterLivenessFixture<BuiltinBackendSpecs, "copilot">> {
  const dir = tempDirs.make("alook-liveness-copilot-");
  const entryPath = writeCopilotSdkFixture(dir);
  const adapter = new artifact.OptionalSdkDriver(
    "copilot",
    "@github/copilot-sdk",
    artifact.copilotWorker,
    () => ({ entry: entryPath, version: "fixture" }),
    { kind: "native" },
  );
  const { session, capabilities } = await openRealSession(
    "copilot",
    { model: { kind: "default" } },
    dir,
    { adapterOverride: adapter, collectEvents: false },
  );

  return {
    session,
    capabilities,
    expectBusySteerQueued: true,
    async completeActiveTurn() {
      appendControl(dir, { cmd: "complete" });
    },
    async exerciseBusySteerRejection(steerCommandId) {
      writeFileSync(join(dir, "throw-next-busy"), "1");
      return session.send({ id: steerCommandId, kind: "user", text: "busy throw" });
    },
    async exerciseTerminalRace() {
      expect(await session.send({ id: "cop-race", kind: "user", text: "race" })).toMatchObject({ status: "accepted" });
      writeFileSync(join(dir, "skip-next-ack"), "1");
      expect(await session.send({ id: "cop-race-steer", kind: "user", text: "unacked" })).toMatchObject({
        status: "accepted",
      });
      appendControl(dir, { cmd: "complete" });
    },
    async emitPostTurnIdleNoise() {
      appendControl(dir, { cmd: "idle_noise" });
      await new Promise((resolve) => setTimeout(resolve, 25));
    },
    async cleanup() {},
  };
}

async function createRealQoderFixture(): Promise<AdapterLivenessFixture<BuiltinBackendSpecs, "qoder">> {
  const dir = tempDirs.make("alook-liveness-qoder-");
  const entryPath = writeQoderSdkFixture(dir);
  const adapter = new artifact.OptionalSdkDriver(
    "qoder",
    "@qoder-ai/qoder-agent-sdk",
    artifact.qoderWorker,
    () => ({ entry: entryPath, version: "fixture" }),
    { kind: "native" },
  );
  const { session, capabilities } = await openRealSession(
    "qoder",
    { model: { kind: "default" } },
    dir,
    { adapterOverride: adapter, collectEvents: false },
  );
  const msgsFile = join(dir, "qoder-msgs.ndjson");
  let handledMsgs = 0;
  const waitMsgs = (count: number) => waitFor(() => expect(readNdjson(msgsFile).length).toBeGreaterThanOrEqual(count));

  return {
    session,
    capabilities,
    async completeActiveTurn(expectedInputs = 1) {
      await waitMsgs(handledMsgs + expectedInputs);
      appendControl(dir, { cmd: "complete_all" });
      handledMsgs = readNdjson(msgsFile).length;
    },
    async exerciseBusySteerRejection(steerCommandId) {
      await waitMsgs(1);
      const before = readNdjson(msgsFile).length;
      const receipt = await session.send({ id: steerCommandId, kind: "user", text: "cancel queued" });
      await waitMsgs(before + 1);
      appendControl(dir, { cmd: "cancel_last_queued" });
      handledMsgs = 1;
      return receipt;
    },
    async exerciseTerminalRace() {
      const before = readNdjson(msgsFile).length;
      expect(await session.send({ id: "qoder-race", kind: "user", text: "cancel started" })).toMatchObject({
        status: "accepted",
      });
      await waitMsgs(before + 1);
      appendControl(dir, { cmd: "start_and_cancel_last" });
      handledMsgs = before + 1;
    },
    async emitPostTurnIdleNoise() {
      appendControl(dir, { cmd: "idle_noise" });
      await new Promise((resolve) => setTimeout(resolve, 25));
    },
    async cleanup() {},
  };
}

async function createRealCursorSdkFixture(): Promise<AdapterLivenessFixture<BuiltinBackendSpecs, "cursor-sdk">> {
  const dir = tempDirs.make("alook-liveness-csdk-");
  const entryPath = writeCursorSdkFixture(dir);
  const adapter = new artifact.OptionalSdkDriver(
    "cursor-sdk",
    "@cursor/sdk",
    artifact.cursorSdkWorker,
    () => ({ entry: entryPath, version: "fixture" }),
  );
  const { session, capabilities } = await openRealSession(
    "cursor-sdk",
    { model: { kind: "named", name: "m1" } },
    dir,
    { adapterOverride: adapter, collectEvents: false },
  );

  return {
    session,
    capabilities,
    expectBusySteerQueued: true,
    async completeActiveTurn() {
      appendControl(dir, { cmd: "complete" });
    },
    async exerciseBusySteerRejection(steerCommandId) {
      writeFileSync(join(dir, "throw-next-steer"), "1");
      return session.send({ id: steerCommandId, kind: "user", text: "steer throw" });
    },
    async exerciseTerminalRace() {
      expect(await session.send({ id: "csdk-race", kind: "user", text: "race" })).toMatchObject({ status: "accepted" });
      expect(await session.send({ id: "csdk-race-steer", kind: "user", text: "steer ok" })).toMatchObject({
        status: "accepted",
      });
      appendControl(dir, { cmd: "complete" });
    },
    async emitPostTurnIdleNoise() {
      appendControl(dir, { cmd: "idle_noise" });
      await new Promise((resolve) => setTimeout(resolve, 25));
    },
    async cleanup() {},
  };
}

const HARNESS_FACTORIES: {
  [Id in BuiltinBackendId]: () => Promise<AdapterLivenessFixture<BuiltinBackendSpecs, Id>>;
} = {
  agy: () => createRealAcpFixture("agy"),
  claude: createRealClaudeFixture,
  "codex-app": () => createRealCodexFixture("codex-app"),
  "codex-cli": () => createRealCodexFixture("codex-cli"),
  cursor: () => createRealAcpFixture("cursor"),
  devin: () => createRealAcpFixture("devin"),
  grok: () => createRealAcpFixture("grok"),
  opencode: createRealOpenCodeFixture,
  pi: createRealPiFixture,
  "pi-durable": createRealPiDurableFixture,
  copilot: createRealCopilotFixture,
  qoder: createRealQoderFixture,
  "cursor-sdk": createRealCursorSdkFixture,
};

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

describe("Invariant 2: universal negative liveness conformance matrix across all registered drivers", () => {
  it("locks every registered backend in createBuiltinAgentDriverRegistry() with zero omissions", () => {
    for (const id of registry.backendIds) {
      expect(HARNESS_FACTORIES[id], `Missing negative conformance harness for backend ${id}`).toBeTypeOf("function");
    }
    expect(Object.keys(HARNESS_FACTORIES).sort()).toEqual([...registry.backendIds].sort());
  });

  it.each(registry.backendIds)(
    "%s passes busy-steer recovery, terminal liveness, idle-noise safety, and capability honesty over real transport",
    async (backendId) => {
      await runAdapterLivenessConformance(
        backendId,
        () => HARNESS_FACTORIES[backendId]() as Promise<AdapterLivenessFixture<BuiltinBackendSpecs, typeof backendId>>,
      );
    },
  );

  it("enforces idle runtime_busy non-destruction and safe_boundary_queue steer_only terminal settlement", async () => {
    const dir = tempDirs.make("alook-liveness-sbq-");
    const command = writeAcpCliFixture(dir, "cursor");
    const promptsFile = join(dir, "prompts.ndjson");
    let busyIdleOnce = false;
    let toolStartedSeen = false;
    const base = registry.get("cursor").createAdapter();
    const origOpen = base.openLane.bind(base);
    vi.spyOn(base, "openLane").mockImplementation(async (ctx, opts) => {
      const lane = await origOpen(ctx, opts);
      const origSend = lane.send.bind(lane);
      vi.spyOn(lane, "send").mockImplementation(async (input) => {
        if (input.mode === "idle" && busyIdleOnce) {
          busyIdleOnce = false;
          return { ok: false, reason: "runtime_busy", error: "transient idle busy" };
        }
        return origSend(input);
      });
      lane.on("runtime_event", (event) => {
        if (event.kind === "tool_call" && event.callId === "sbq-t1") {
          queueMicrotask(() => { toolStartedSeen = true; });
        }
      });
      return lane;
    });
    const baseCaps = registry.get("cursor").capabilities as BackendCapabilities;
    const { session, capabilities } = await openRealSession(
      "cursor",
      { model: { kind: "default" }, command, environment: { ALOOK_FIXTURE_DIR: dir } },
      dir,
      {
        adapterOverride: base,
        capabilitiesOverride: { ...baseCaps, midTurnDelivery: "safe_boundary_queue" },
        collectEvents: false,
      },
    );
    let handledPrompts = 0;
    await runAdapterLivenessConformance("cursor", async () => ({
      session,
      capabilities,
      expectBusySteerQueued: true,
      async completeActiveTurn(expectedInputs = 1) {
        await waitFor(
          () => expect(readNdjson(promptsFile).length).toBeGreaterThanOrEqual(handledPrompts + expectedInputs),
        );
        appendControl(dir, { cmd: "complete_all" });
        handledPrompts = readNdjson(promptsFile).length;
      },
      async exerciseBusySteerRejection(steerCommandId) {
        toolStartedSeen = false;
        appendControl(dir, {
          cmd: "update",
          update: { sessionUpdate: "tool_call", toolCallId: "sbq-t1", title: "run", status: "in_progress" },
        });
        await waitFor(() => expect(toolStartedSeen).toBe(true));
        return session.send({ id: steerCommandId, kind: "user", text: "sbq busy" });
      },
      async exerciseIdleRuntimeBusy(commandId) {
        busyIdleOnce = true;
        return session.send({ id: commandId, kind: "user", text: "idle busy" });
      },
      async exerciseTerminalRace() {
        const before = readNdjson(promptsFile).length;
        expect(await session.send({ id: "sbq-race", kind: "user", text: "sbq race" })).toMatchObject({
          status: "accepted",
        });
        await waitFor(() => expect(readNdjson(promptsFile).length).toBeGreaterThanOrEqual(before + 1));
        appendControl(dir, { cmd: "complete_all" });
        handledPrompts = readNdjson(promptsFile).length;
      },
      async emitPostTurnIdleNoise() {
        appendControl(dir, { cmd: "update", update: { sessionUpdate: "plan" } });
        await new Promise((resolve) => setTimeout(resolve, 20));
      },
      async cleanup() {},
    }));
  });
});
