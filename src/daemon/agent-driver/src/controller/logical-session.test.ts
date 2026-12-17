import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, lstatSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { ChildProcess } from "node:child_process";
import type {
  AgentDriverError,
  AgentDriverHost,
  AgentEvent,
  AgentMessage,
  BackendCapabilities,
  BuiltinBackendId,
  BuiltinBackendSpecs,
  CapabilitiesOf,
  ConfigOf,
  PreparedExecutionResource,
  RuntimeSettingsUpdate,
  RuntimeSettingsUpdateResult,
} from "../contract.js";
import type {
  BackendAdapter, BackendExecution, AdapterLaunchContext, AdapterEvent, LaneAdmission, LaneInterruptInput,
  LaneSendInput, LaneStartInput, RuntimeLane, RuntimeLaneEventMap, RuntimeLaneOpenOptions, SpawnedProcessHandle,
} from "../internal/adapter.js";
import { createFakeAgentDriverHost } from "../testing/fake-host.js";
import { runAgentDriverConformance } from "../testing/conformance.js";
import { LogicalAgentSession } from "./logical-session.js";
import { createProcessLane, ProcessLane } from "./process-host.js";
import { SdkLane } from "./sdk-host.js";
import { capabilitiesFor } from "../registry.js";

const configs: Record<BuiltinBackendId, unknown> = {
  qoder: { model: { kind: "default" } },
  copilot: { model: { kind: "default" } },
  "cursor-sdk": { model: { kind: "named", name: "fixture" } },
  "pi-durable": { model: { kind: "named", name: "openai/fixture" }, provider: { kind: "default" } },
  claude: { model: { kind: "default" }, provider: { kind: "default" }, mode: "default" },
  "codex-app": { model: { kind: "default" }, mode: "default" },
  "codex-cli": { model: { kind: "default" }, mode: "default" },
  cursor: { model: { kind: "default" } },
  agy: { model: { kind: "default" } },
  grok: { model: { kind: "default" } },
  opencode: { model: { kind: "default" } },
  pi: { model: { kind: "default" }, provider: { kind: "default" } },
};

class FakeDriver implements BackendAdapter {
  readonly instructionDelivery = { kind: "workspace_file", canonical: "AGENTS.md", aliases: ["CLAUDE.md"] } as const;
  readonly currentSessionId = null;
  readonly processes: Array<ChildProcess & { stdout: PassThrough; stderr: PassThrough; stdin: PassThrough }> = [];
  readonly spawnContexts: AdapterLaunchContext[] = [];
  readonly writes: string[] = [];
  lane?: SdkLane;
  sdkHandle?: {
    isStreaming: boolean;
    prompt: ReturnType<typeof vi.fn>;
    steer: ReturnType<typeof vi.fn>;
    abort: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
  };
  failSpawn?: Error;
  failPrompt?: Error;
  failAbort?: Error;
  failDispose?: Error;
  rejectWrites = false;
  hangDispose = false;
  spawnGate?: Promise<void>;
  sdkOpenGate?: Promise<void>;
  laneOverride?: RuntimeLane;
  laneFactory?: (ctx: AdapterLaunchContext) => RuntimeLane;
  promptAdmissionTimeoutMs?: number;
  beginTurn: (() => string) | undefined = () => {
    this.currentTerminalOwner = `${this.id}:test:${++this.terminalSequence}`;
    return this.currentTerminalOwner;
  };
  private terminalSequence = 0;
  currentTerminalOwner?: string;

  constructor(readonly id: BuiltinBackendId, readonly execution: BackendExecution) {}
  probe() { return { status: "healthy" as const }; }
  async discoverRecentContext() {
    return { sessionFiles: { capability: "unavailable" as const, items: [] }, recentProjects: [] };
  }
  async openLane(ctx: AdapterLaunchContext, options?: RuntimeLaneOpenOptions): Promise<RuntimeLane> {
    if (this.laneFactory) return this.laneFactory(ctx);
    if (this.laneOverride) return this.laneOverride;
    if (this.execution.transport.kind === "in_process_sdk") return this.createSdkLane(ctx);
    return createProcessLane(this, ctx, {
      onRawStdoutLine: options?.onRawStdoutLine,
      stopAfterTurn: this.id === "opencode",
      promptAdmissionTimeoutMs: this.promptAdmissionTimeoutMs,
    });
  }
  async spawn(ctx: AdapterLaunchContext) {
    await this.spawnGate;
    if (this.failSpawn) throw this.failSpawn;
    this.spawnContexts.push(ctx);
    const proc = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdin: new PassThrough(),
      pid: undefined,
      exitCode: null,
      signalCode: null,
      kill: vi.fn(() => true),
    }) as unknown as ChildProcess & { stdout: PassThrough; stderr: PassThrough; stdin: PassThrough };
    this.processes.push(proc);
    return { process: proc };
  }
  async createSdkLane(_ctx: AdapterLaunchContext): Promise<SdkLane> {
    await this.sdkOpenGate;
    const handle = {
      isStreaming: false,
      prompt: vi.fn(async () => {
        if (this.failPrompt) throw this.failPrompt;
      }),
      steer: vi.fn(async () => {}),
      abort: vi.fn(async () => {
        if (this.failAbort) throw this.failAbort;
      }),
      dispose: vi.fn(() => {
        if (this.failDispose) return Promise.reject(this.failDispose);
        return this.hangDispose ? new Promise<void>(() => {}) : Promise.resolve();
      }),
    };
    this.sdkHandle = handle;
    this.lane = new SdkLane(handle, "sdk-session");
    return this.lane;
  }
  normalizeLine(line: string): AdapterEvent[] { const event = JSON.parse(line) as AdapterEvent; return [event.kind === "turn_end" ? { outcome: "success", ...event } : event]; }
  async interrupt(_input: LaneInterruptInput, process: SpawnedProcessHandle): Promise<boolean> {
    return process.kill("SIGINT");
  }
  encodeMessage(text: string): string {
    this.writes.push(text);
    return this.rejectWrites ? "" : text;
  }
}

class ControlledRuntimeLane implements RuntimeLane {
  readonly currentSessionId = null;
  readonly events = new EventEmitter();
  startAdmission: LaneAdmission = { ok: true, acceptedAs: "prompt", receipt: "claude:test:1" };
  sendAdmission: LaneAdmission = { ok: true, acceptedAs: "prompt", receipt: "claude:test:2" };
  startPromise?: Promise<LaneAdmission>;
  startImpl?: (input: LaneStartInput) => Promise<LaneAdmission>;
  sendPromise?: Promise<LaneAdmission>;
  sendImpl?: (input: LaneSendInput) => Promise<LaneAdmission>;
  onStart?: (input: LaneStartInput) => void;
  onSend?: (input: LaneSendInput) => void;
  readonly stop = vi.fn(async () => {});
  readonly interrupt = vi.fn(async () => false);
  updateSettingsImpl?: (input: RuntimeSettingsUpdate) => Promise<RuntimeSettingsUpdateResult>;
  readonly updateSettings = vi.fn((input: RuntimeSettingsUpdate) =>
    this.updateSettingsImpl?.(input) ?? Promise.resolve({ status: "unsupported" as const }));

  on<K extends keyof RuntimeLaneEventMap>(
    event: K,
    listener: (value: RuntimeLaneEventMap[K]) => void,
  ): void {
    this.events.on(event, listener);
  }
  start(input: LaneStartInput): Promise<LaneAdmission> {
    this.onStart?.(input);
    if (this.startImpl) return this.startImpl(input);
    return this.startPromise ?? Promise.resolve(this.startAdmission);
  }
  send(input: LaneSendInput): Promise<LaneAdmission> {
    this.onSend?.(input);
    if (this.sendImpl) return this.sendImpl(input);
    return this.sendPromise ?? Promise.resolve(this.sendAdmission);
  }
  emit(event: AdapterEvent): void {
    this.events.emit("runtime_event", event);
  }
}

describe("LogicalAgentSession reasoning settings boundary", () => {
  it("holds an idle delivery until the settings update is applied", async () => {
    const lane = new ControlledRuntimeLane();
    lane.startAdmission = { ok: true, acceptedAs: "prompt", receipt: "codex-cli:test:1" };
    lane.sendAdmission = { ok: true, acceptedAs: "prompt", receipt: "codex-cli:test:2" };
    const update = deferredValue<RuntimeSettingsUpdateResult>();
    const sent = vi.fn();
    lane.onSend = sent;
    lane.updateSettingsImpl = () => update.promise;
    const { session } = makeSession("codex-cli", { lane });

    await expect(session.start({ id: "first", kind: "user", text: "hello" })).resolves.toMatchObject({
      status: "accepted",
    });
    const settings = session.updateSettings!({ reasoningEffort: "high" });
    lane.emit({ kind: "turn_end", sessionId: "thread_1", turnOwner: "codex-cli:test:1" });
    await Promise.resolve();

    await expect(session.send({ id: "second", kind: "user", text: "next" })).resolves.toMatchObject({
      status: "queued",
    });
    expect(sent).toHaveBeenCalledTimes(0);

    update.resolve({ status: "acknowledged", effective: "next_turn" });
    await expect(settings).resolves.toEqual({ status: "acknowledged", effective: "next_turn" });
    await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
  });

  it("rejects settings updates after the session is closed", async () => {
    const { session } = makeSession("codex-cli");
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });

    await expect(session.updateSettings!({ reasoningEffort: "high" })).resolves.toMatchObject({
      status: "failed",
      error: { code: "settings_session_closed", retryable: true },
    });
  });

  it("reports unsupported when the runtime lane has no settings method", async () => {
    const lane = new ControlledRuntimeLane();
    lane.startAdmission = { ok: true, acceptedAs: "prompt", receipt: "codex-cli:test:1" };
    Object.defineProperty(lane, "updateSettings", { value: undefined });
    const { session } = makeSession("codex-cli", { lane });
    await expect(session.start({ id: "first", kind: "user", text: "hello" })).resolves.toMatchObject({
      status: "accepted",
    });

    await expect(session.updateSettings!({ reasoningEffort: "high" })).resolves.toEqual({
      status: "unsupported",
    });
  });

  it("normalizes a runtime lane settings throw", async () => {
    const lane = new ControlledRuntimeLane();
    lane.startAdmission = { ok: true, acceptedAs: "prompt", receipt: "codex-cli:test:1" };
    lane.updateSettingsImpl = async () => {
      throw new Error("lane settings exploded");
    };
    const { session } = makeSession("codex-cli", { lane });
    await expect(session.start({ id: "first", kind: "user", text: "hello" })).resolves.toMatchObject({
      status: "accepted",
    });

    await expect(session.updateSettings!({ reasoningEffort: "high" })).resolves.toMatchObject({
      status: "failed",
      error: { code: "settings_update_failed", retryable: true },
    });
  });

  it("does not permanently wedge queued turns or subsequent settings updates after unsupported or failed updateSettings", async () => {
    const lane = new ControlledRuntimeLane();
    lane.startAdmission = { ok: true, acceptedAs: "prompt", receipt: "codex-cli:test:1" };
    lane.sendAdmission = { ok: true, acceptedAs: "prompt", receipt: "codex-cli:test:2" };
    const sent = vi.fn();
    lane.onSend = sent;
    let attempt = 0;
    lane.updateSettingsImpl = async () => {
      attempt += 1;
      if (attempt === 1) return { status: "unsupported" };
      if (attempt === 2) throw new Error("transient settings failure");
      return { status: "acknowledged", effective: "next_turn" };
    };
    const { session } = makeSession("codex-cli", { lane });

    await expect(session.start({ id: "first", kind: "user", text: "hello" })).resolves.toMatchObject({
      status: "accepted",
    });
    lane.emit({ kind: "turn_end", sessionId: "thread_1", turnOwner: "codex-cli:test:1" });
    await Promise.resolve();

    await expect(session.updateSettings!({ reasoningEffort: "high" })).resolves.toEqual({
      status: "unsupported",
    });
    await expect(session.updateSettings!({ reasoningEffort: "medium" })).resolves.toMatchObject({
      status: "failed",
      error: { code: "settings_update_failed", retryable: true },
    });
    await expect(session.updateSettings!({ reasoningEffort: "low" })).resolves.toEqual({
      status: "acknowledged",
      effective: "next_turn",
    });

    await expect(session.send({ id: "second", kind: "user", text: "next turn" })).resolves.toMatchObject({
      status: "accepted",
    });
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it("holds idle deliveries until every chained concurrent updateSettings settles", async () => {
    const lane = new ControlledRuntimeLane();
    lane.startAdmission = { ok: true, acceptedAs: "prompt", receipt: "codex-cli:test:1" };
    lane.sendAdmission = { ok: true, acceptedAs: "prompt", receipt: "codex-cli:test:2" };
    const firstUpdate = deferredValue<RuntimeSettingsUpdateResult>();
    const secondUpdate = deferredValue<RuntimeSettingsUpdateResult>();
    const sent = vi.fn();
    lane.onSend = sent;
    let callCount = 0;
    lane.updateSettingsImpl = () => {
      callCount += 1;
      return callCount === 1 ? firstUpdate.promise : secondUpdate.promise;
    };
    const { session } = makeSession("codex-cli", { lane });

    await expect(session.start({ id: "first", kind: "user", text: "hello" })).resolves.toMatchObject({
      status: "accepted",
    });
    lane.emit({ kind: "turn_end", sessionId: "thread_1", turnOwner: "codex-cli:test:1" });
    // Flush macrotask so completeSessionTurn's post-turn chain has completely settled to idle.
    await new Promise((resolve) => setTimeout(resolve, 0));

    const p1 = session.updateSettings!({ reasoningEffort: "high" });
    const p2 = session.updateSettings!({ reasoningEffort: "low" });
    await expect(session.send({ id: "second", kind: "user", text: "after both" })).resolves.toMatchObject({
      status: "queued",
    });

    firstUpdate.resolve({ status: "acknowledged", effective: "next_turn" });
    await expect(p1).resolves.toEqual({ status: "acknowledged", effective: "next_turn" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sent).toHaveBeenCalledTimes(0);

    secondUpdate.resolve({ status: "acknowledged", effective: "next_turn" });
    await expect(p2).resolves.toEqual({ status: "acknowledged", effective: "next_turn" });
    await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
  });

  it("waits for a second updateSettings chained after turn_end before dispatching a queued turn", async () => {
    const lane = new ControlledRuntimeLane();
    lane.startAdmission = { ok: true, acceptedAs: "prompt", receipt: "codex-cli:test:1" };
    lane.sendAdmission = { ok: true, acceptedAs: "prompt", receipt: "codex-cli:test:2" };
    const firstUpdate = deferredValue<RuntimeSettingsUpdateResult>();
    const secondUpdate = deferredValue<RuntimeSettingsUpdateResult>();
    const sent = vi.fn();
    lane.onSend = sent;
    let callCount = 0;
    lane.updateSettingsImpl = () => {
      callCount += 1;
      return callCount === 1 ? firstUpdate.promise : secondUpdate.promise;
    };
    const { session } = makeSession("codex-cli", { lane });

    await expect(session.start({ id: "first", kind: "user", text: "hello" })).resolves.toMatchObject({
      status: "accepted",
    });
    const p1 = session.updateSettings!({ reasoningEffort: "high" });
    await expect(session.send({ id: "second", kind: "user", text: "queued behind both", delivery: "next_turn" })).resolves.toMatchObject({
      status: "queued",
    });

    // End turn 1 while p1 is still in flight; completeSessionTurn awaits tail1.
    lane.emit({ kind: "turn_end", sessionId: "thread_1", turnOwner: "codex-cli:test:1" });
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Chain p2 after completeSessionTurn has already captured tail1.
    const p2 = session.updateSettings!({ reasoningEffort: "low" });

    firstUpdate.resolve({ status: "acknowledged", effective: "next_turn" });
    await expect(p1).resolves.toEqual({ status: "acknowledged", effective: "next_turn" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sent).toHaveBeenCalledTimes(0);

    secondUpdate.resolve({ status: "acknowledged", effective: "next_turn" });
    await expect(p2).resolves.toEqual({ status: "acknowledged", effective: "next_turn" });
    await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
  });
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function deferredValue<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function executionFor(backend: BuiltinBackendId): BackendExecution {
  if (backend === "opencode") {
    return {
      lifetime: "session",
      transport: { kind: "http_sse", protocol: "opencode.test.v2" },
      wakeStart: "immediate",
      terminalOwnership: "transport_request",
    };
  }
  if (backend === "cursor" || backend === "grok") {
    return {
      lifetime: "session",
      transport: { kind: "stdio_rpc", protocol: `${backend}.test.v1` },
      wakeStart: "immediate",
      terminalOwnership: "transport_request",
    };
  }
  return backend === "pi"
    ? {
        lifetime: "session",
        transport: { kind: "in_process_sdk", protocol: "pi.test.v1" },
        wakeStart: "immediate",
        terminalOwnership: "prompt_invocation",
      }
    : {
        lifetime: "session",
        transport: { kind: "stdio_stream", protocol: `${backend}.test.v1` },
        wakeStart: "immediate",
        terminalOwnership: "vendor_message",
      };
}

function makeSession<Id extends BuiltinBackendId>(
  backend: Id,
  options: {
    prepared?: PreparedExecutionResource;
    timeout?: number;
    resumeSessionId?: string;
    workingDirectory?: string;
    instructions?: string;
    execution?: BackendExecution;
    lane?: RuntimeLane;
    laneFactory?: (ctx: AdapterLaunchContext) => RuntimeLane;
    transientStartRetryDelaysMs?: readonly number[];
    authoritativeOwner?: boolean;
    capabilities?: BackendCapabilities;
    promptAdmissionTimeoutMs?: number;
    now?: () => number;
    prepareDeliveryBatch?: AgentDriverHost["prepareDeliveryBatch"];
  } = {},
) {
  const driver = new FakeDriver(backend, options.execution ?? executionFor(backend));
  driver.laneOverride = options.lane;
  driver.laneFactory = options.laneFactory;
  driver.promptAdmissionTimeoutMs = options.promptAdmissionTimeoutMs;
  if (options.authoritativeOwner) driver.beginTurn = undefined;
  const baseHost = createFakeAgentDriverHost(options.prepared);
  const host = {
    ...baseHost,
    ...(options.now ? { now: options.now } : {}),
    ...(options.prepareDeliveryBatch ? { prepareDeliveryBatch: options.prepareDeliveryBatch } : {}),
  };
  const prepared: PreparedExecutionResource = {
    environmentLayers: {
      base: {}, hostStatic: {}, identityProtected: {}, platformProtected: {},
      runtimeProtected: {}, networkProtected: {}, credentialSensitive: {},
    },
    async release(input) { host.releases.push(input); },
    ...options.prepared,
  };
  const session = new LogicalAgentSession<BuiltinBackendSpecs, Id>(
    backend,
    configs[backend] as never,
    {
      workingDirectory: options.workingDirectory ?? process.cwd(),
      instructions: options.instructions ?? "",
      launchId: `launch-${backend}`,
      resumeSessionId: options.resumeSessionId,
    },
    driver as unknown as BackendAdapter<Id, ConfigOf<BuiltinBackendSpecs, Id>>,
    // A test-only override exercises provider-agnostic queue semantics without widening production registrations.
    (options.capabilities ?? capabilitiesFor(backend)) as CapabilitiesOf<BuiltinBackendSpecs, Id>,
    host,
    prepared,
    options.timeout ?? 100,
    options.transientStartRetryDelaysMs,
  );
  return { session, driver, host };
}

function makeSafeBoundarySession<Id extends BuiltinBackendId>(backend: Id, options: Parameters<typeof makeSession<Id>>[1] = {}) {
  return makeSession(backend, { ...options, capabilities: { ...(capabilitiesFor(backend) as BackendCapabilities), midTurnDelivery: "safe_boundary_queue" } as BackendCapabilities });
}

async function emit(driver: FakeDriver, event: AdapterEvent): Promise<void> {
  emitNow(driver, event);
  await Promise.resolve();
}

function emitNow(driver: FakeDriver, event: AdapterEvent): void {
  const ownedEvent = event.kind === "turn_end" && !event.turnOwner && driver.currentTerminalOwner
    ? { ...event, turnOwner: driver.currentTerminalOwner }
    : event;
  if (driver.id === "pi") driver.lane!.emitEvents([ownedEvent]);
  else driver.processes.at(-1)!.stdout.write(`${JSON.stringify(ownedEvent)}\n`);
}

describe("shared input responsibility and evidence", () => {
  it("preserves merged members, rejects overlapping attempts, and fences a returned input's old attempt", async () => {
    const lane = new ControlledRuntimeLane();
    lane.startAdmission = { ok: true, acceptedAs: "prompt", receipt: "codex-cli:test:1" };
    lane.sendAdmission = { ok: true, acceptedAs: "steer", receipt: "codex-cli:test:1" };
    const starts: LaneStartInput[] = [];
    const sends: LaneSendInput[] = [];
    lane.onStart = (input) => starts.push(input);
    lane.onSend = (input) => sends.push(input);
    const { session } = makeSession("codex-cli", { lane, capabilities: { ...capabilitiesFor("codex-cli"), midTurnDelivery: "steer" } });
    const observed: AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>[] = [];
    const collecting = (async () => { for await (const event of session.events) observed.push(event); })();
    try {
      await session.start({ id: "A", kind: "user", text: "root" });
      const accepted = await session.send({ id: "B", kind: "user", text: "extra" });
      expect(await session.send({ text: "extra", kind: "user", id: "B", attemptId: "B" })).toEqual(accepted);
      expect(starts[0]!.inputs).toEqual([{ commandId: "A", attemptId: "A" }]);
      expect(sends[0]!.inputs).toEqual([{ commandId: "B", attemptId: "B" }]);
      expect(await session.send({ id: "B", attemptId: "B2", kind: "user", text: "extra" })).toMatchObject({ status: "rejected", reason: "duplicate_conflict" });
      lane.emit({ kind: "input_returned", inputs: [{ commandId: "B", attemptId: "B" }], evidence: "explicitly_rejected", reason: "native_busy", retryable: true });
      expect(await session.send({ id: "B", attemptId: "B2", kind: "user", text: "changed" })).toMatchObject({ status: "rejected", reason: "duplicate_conflict" });
      expect(await session.send({ id: "B", attemptId: "B2", kind: "user", text: "extra" })).toMatchObject({ status: "accepted" });
      lane.emit({ kind: "input_returned", inputs: [{ commandId: "B", attemptId: "B" }], evidence: "unknown", reason: "late" });
      lane.emit({ kind: "error", scope: "input", message: "extra input refused" });
      lane.emit({ kind: "turn_end", turnOwner: "codex-cli:test:1", outcome: "success" });
    } finally { await session.stop({ reason: "shutdown", forceAfterMs: 10 }); await collecting; }
    expect(observed.filter((event) => event.type === "command_returned")).toEqual([
      expect.objectContaining({ input: { commandId: "B", attemptId: "B" }, ordinal: 2, evidence: "explicitly_rejected", message: expect.objectContaining({ text: "extra" }) }),
    ]);
    expect(observed).toContainEqual(expect.objectContaining({ type: "turn_completed", result: { outcome: "success", backendSessionId: "" } }));
  });

  it("scopes an immediate steering refusal to B while root A succeeds", async () => {
    const lane = new ControlledRuntimeLane();
    lane.startAdmission = { ok: true, acceptedAs: "prompt", receipt: "codex-cli:test:1" };
    lane.sendAdmission = { ok: false, reason: "input_rejected", error: "extra input refused" };
    const { session } = makeSession("codex-cli", { lane });
    const events: AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>[] = [];
    const collecting = (async () => { for await (const event of session.events) events.push(event); })();
    await session.start({ id: "A", kind: "user", text: "root" });
    expect(await session.send({ id: "B", kind: "user", text: "extra" })).toMatchObject({ status: "rejected" });
    expect(session.snapshot().activeTurn?.commandIds).toEqual(["A"]);
    lane.emit({ kind: "turn_end", turnOwner: "codex-cli:test:1", outcome: "success" });
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
    await collecting;
    expect(events).toContainEqual(expect.objectContaining({ type: "command_failed", scope: "input", commandId: "B" }));
    expect(events).toContainEqual(expect.objectContaining({ type: "turn_completed", commandIds: ["A"], result: expect.objectContaining({ outcome: "success" }) }));
  });

  it("keeps child tools, text, errors and terminals outside root authority", async () => {
    const lane = new ControlledRuntimeLane();
    lane.startAdmission = { ok: true, acceptedAs: "prompt", receipt: "codex-cli:test:1" };
    const { session } = makeSession("codex-cli", { lane });
    const observed: AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>[] = [];
    const collecting = (async () => { for await (const event of session.events) observed.push(event); })();
    try {
      await session.start({ id: "A", kind: "user", text: "root" });
      lane.emit({ kind: "tool_call", callId: "1", name: "root tool", input: {} });
      const attribution = { scope: "child", agentId: "child-A" } as const;
      lane.emit({ kind: "tool_call", callId: "1", name: "child tool", input: {}, attribution });
      lane.emit({ kind: "tool_output", callId: "1", name: "child tool", outcome: "failed", attribution });
      lane.emit({ kind: "assistant_message_completed", text: "child text", attribution });
      lane.emit({ kind: "error", message: "child failed", attribution });
      lane.emit({ kind: "turn_end", turnOwner: "codex-cli:test:1", outcome: "failed", attribution });
      expect(session.snapshot().diagnostics.metrics.outstandingToolUses).toBe(1);
      expect(session.snapshot().state).toBe("working");
      lane.emit({ kind: "turn_end", turnOwner: "codex-cli:test:1", outcome: "success" });
    } finally { await session.stop({ reason: "shutdown", forceAfterMs: 10 }); await collecting; }
    expect(observed.filter((event) => event.type === "activity")).toHaveLength(5);
    expect(observed.filter((event) => event.type === "assistant_message_completed")).toEqual([]);
    expect(observed.filter((event) => event.type === "turn_completed")).toEqual([expect.objectContaining({ result: { outcome: "success", backendSessionId: "" } })]);
  });

  it("retains attributed model facts without changing root work, text or terminal authority", async () => {
    const lane = new ControlledRuntimeLane();
    lane.startAdmission = { ok: true, acceptedAs: "prompt", receipt: "codex-cli:test:1" };
    const { session } = makeSession("codex-cli", { lane, now: () => 1_000 });
    const events: AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>[] = [];
    const collecting = (async () => { for await (const event of session.events) events.push(event); })();
    try {
      await session.start({ id: "A", kind: "user", text: "root" });
      lane.emit({ kind: "model_observed", observation: { model: "root", source: "response", responseId: "one" } });
      lane.emit({ kind: "model_observed", observation: { model: "child", source: "response" }, attribution: { scope: "child", agentId: "child" } });
      lane.emit({ kind: "model_observed", observation: { model: "summary", source: "aggregate" } });
      expect(session.snapshot().observedModel).toEqual({ model: "root", source: "response", responseId: "one", observedAt: 1_000 });
      expect(session.snapshot().state).toBe("working");
      lane.emit({ kind: "assistant_message_completed", text: "reply" });
      lane.emit({ kind: "turn_end", turnOwner: "codex-cli:test:1", outcome: "success" });
      expect(session.snapshot().state).toBe("idle");
    } finally { await session.stop({ reason: "shutdown", forceAfterMs: 10 }); await collecting; }
    expect(events.filter((event) => event.type === "model_observed")).toHaveLength(3);
    expect(events).toContainEqual(expect.objectContaining({ type: "assistant_message_completed", text: "reply" }));
    expect(events).toContainEqual(expect.objectContaining({ type: "turn_completed", result: expect.objectContaining({ outcome: "success" }) }));
  });

  it("reports same-ID recovery and absent terminal evidence as unverified and unknown", async () => {
    const lane = new ControlledRuntimeLane();
    lane.startAdmission = { ok: true, acceptedAs: "prompt", receipt: "codex-cli:test:1" };
    lane.onStart = () => lane.emit({ kind: "session_init", sessionId: "saved" });
    const { session } = makeSession("codex-cli", { lane, resumeSessionId: "saved" });
    const observed: AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>[] = [];
    const collecting = (async () => { for await (const event of session.events) observed.push(event); })();
    try {
      await session.start({ id: "A", kind: "user", text: "root" });
      expect(session.snapshot().diagnostics.metrics.resumeOutcome).toBe("unverified");
      lane.emit({ kind: "turn_end", turnOwner: "codex-cli:test:1" });
    } finally { await session.stop({ reason: "shutdown", forceAfterMs: 10 }); await collecting; }
    expect(observed).toContainEqual(expect.objectContaining({ type: "session_acquired", acquisition: { status: "unverified", evidence: "none" } }));
    expect(observed).toContainEqual(expect.objectContaining({ type: "turn_completed", result: { outcome: "unknown", backendSessionId: "saved" } }));
  });
});

async function take(
  iterator: AsyncIterator<AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>>,
  count: number,
) {
  const events: Array<AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>> = [];
  while (events.length < count) {
    const next = await iterator.next();
    if (next.done) break;
    if (next.value.type !== "session_acquired" && next.value.type !== "configuration_observed") events.push(next.value);
  }
  return events;
}

describe.each(["claude", "codex-cli", "cursor", "grok", "opencode", "pi"] as const)("%s logical-session conformance", (backend) => {
  it("projects the public bounded turn-silence defaults", async () => {
    const { session } = makeSession(backend);
    expect(session.snapshot().diagnostics.turnSilence).toEqual({
      nativeIdleTimeoutMs: 300_000,
      daemonGraceMs: 60_000,
      recoveryGraceMs: 60_000,
      maxRecoveryExtensions: 1,
      normalBudgetMs: 360_000,
    });
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("projects adapter recovery as exact-turn public recovery events", async () => {
    const { session, driver } = makeSession(backend);
    const iterator = session.events[Symbol.asyncIterator]();
    const started = await session.start({ id: "recovery-root", kind: "user", text: "start" });
    expect(started.status).toBe("accepted");
    const turnId = started.status === "accepted" ? started.turnId : "unreachable";

    await emit(driver, { kind: "runtime_recovery", stage: "retrying", source: `${backend}.retry` });
    await emit(driver, { kind: "runtime_recovery", stage: "recovered", source: `${backend}.retry` });

    const recoveryEvents: Array<AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>> = [];
    while (recoveryEvents.length < 2) {
      const next = await iterator.next();
      if (next.done) break;
      if (next.value.type === "recovery") recoveryEvents.push(next.value);
    }
    expect(recoveryEvents).toEqual([
      expect.objectContaining({ type: "recovery", turnId, stage: "retrying", source: `${backend}.retry` }),
      expect.objectContaining({ type: "recovery", turnId, stage: "recovered", source: `${backend}.retry` }),
    ]);
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("passes the exported black-box conformance suite", async () => {
    const { session, driver } = makeSession(backend);
    await runAgentDriverConformance(async () => ({
      session,
      async completeFirstTurn() {
        await emit(driver, { kind: "turn_end", sessionId: `${backend}-session` });
        if (driver.execution.lifetime === "turn") {
          driver.processes[0].emit("exit", 0, null);
          await Promise.resolve();
        }
      },
    }));
  });

  it("rejects send-before-start, preserves idempotency, and rejects a second start", async () => {
    const { session } = makeSession(backend);
    expect(await session.send({ id: "early", kind: "user", text: "early" })).toEqual({ status: "rejected", reason: "not_started" });
    const first = session.start({ id: "one", kind: "user", text: "hello" });
    const duplicate = session.start({ id: "one", kind: "user", text: "hello" });
    expect(await duplicate).toEqual(await first);
    expect(await session.start({ id: "two", kind: "user", text: "again" })).toEqual({ status: "rejected", reason: "already_started" });
    expect(await session.send({ id: "one", kind: "user", text: "different" })).toEqual({ status: "rejected", reason: "duplicate_conflict" });
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("replays an exact send receipt while rejecting changed input or start/send ownership", async () => {
    const { session } = makeSession(backend);
    const first = { id: "first-owned", kind: "user" as const, text: "first", sequence: 1 };
    const started = await session.start(first);
    expect(await session.start({ ...first })).toEqual(started);
    expect(await session.send({ ...first })).toEqual({ status: "rejected", reason: "duplicate_conflict" });
    const next = { id: "next-owned", kind: "user" as const, text: "[fixed time] next\n\nfooter", sequence: 2 };
    const sent = await session.send(next);
    expect(sent.status).not.toBe("rejected");
    expect(await session.send({ ...next })).toEqual(sent);
    for (const input of [
      { ...next, text: "[later time] next\n\nfooter" },
      { ...next, sequence: 3 },
      { ...next, kind: "system" as const },
    ]) {
      expect(await session.send(input)).toEqual({ status: "rejected", reason: "duplicate_conflict" });
    }
    expect(await session.start({ ...next })).toEqual({ status: "rejected", reason: "duplicate_conflict" });
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("attaches the iterator before start and loses no normalized event", async () => {
    const { session, driver } = makeSession(backend);
    const iterator = session.events[Symbol.asyncIterator]() as AsyncIterator<AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>>;
    const pending = take(iterator, 5);
    await session.start({ id: "one", kind: "user", text: "hello" });
    await emit(driver, { kind: "session_init", sessionId: backend === "pi" ? "sdk-session" : `${backend}-session` });
    await emit(driver, { kind: "assistant_reasoning_completed", text: "think" });
    await emit(driver, { kind: "assistant_message_completed", text: "answer" });
    const events = await pending;
    expect(events.map((event) => event.type)).toEqual([
      "command_accepted", "turn_started", "session_started", "assistant_reasoning_completed", "assistant_message_completed",
    ]);
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });
});

describe("root-turn text assembly", () => {
  it("keeps provider deltas private, emits payload-free heartbeats, and publishes one authoritative message", async () => {
    const lane = new ControlledRuntimeLane();
    const { session } = makeSession("claude", { lane });
    const iterator = session.events[Symbol.asyncIterator]();
    await session.start({ id: "one", kind: "user", text: "start" });

    lane.emit({ kind: "assistant_message_delta", text: "hel" });
    lane.emit({ kind: "assistant_message_delta", text: "lo" });
    lane.emit({ kind: "assistant_message_completed", text: "hello" });
    lane.emit({ kind: "turn_end", sessionId: "vendor-session", turnOwner: "claude:test:1" });

    const events = await take(iterator as never, 6);
    expect(events.map((event) => event.type)).toEqual([
      "command_accepted",
      "turn_started",
      "work_heartbeat",
      "assistant_message_completed",
      "session_started",
      "turn_completed",
    ]);
    expect(events.filter((event) => event.type === "assistant_message_completed"))
      .toMatchObject([{ text: "hello", truncated: false }]);
    for (const heartbeat of events.filter((event) => event.type === "work_heartbeat")) {
      expect(heartbeat).not.toHaveProperty("text");
    }
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("flushes a delta-only backend once at its trusted turn boundary", async () => {
    const lane = new ControlledRuntimeLane();
    lane.startAdmission = { ok: true, acceptedAs: "prompt", receipt: "cursor:test:1" };
    const { session } = makeSession("cursor", { lane });
    const iterator = session.events[Symbol.asyncIterator]();
    await session.start({ id: "one", kind: "user", text: "start" });

    lane.emit({ kind: "assistant_message_delta", text: "hel" });
    lane.emit({ kind: "assistant_message_delta", text: "lo" });
    lane.emit({ kind: "turn_end", sessionId: "vendor-session", turnOwner: "cursor:test:1" });

    const events = await take(iterator as never, 6);
    expect(events.filter((event) => event.type === "assistant_message_completed"))
      .toMatchObject([{ text: "hello", truncated: false }]);
    expect(events.findIndex((event) => event.type === "assistant_message_completed"))
      .toBeLessThan(events.findIndex((event) => event.type === "turn_completed"));
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("discards only pending fragments on an owned terminal, preserving prior completions", async () => {
    const lane = new ControlledRuntimeLane();
    const { session } = makeSession("claude", { lane });
    const observed: Array<AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>> = [];
    const collecting = (async () => { for await (const event of session.events) observed.push(event); })();
    await session.start({ id: "one", kind: "user", text: "start" });
    lane.emit({ kind: "assistant_message_completed", text: "complete message" });
    lane.emit({ kind: "assistant_reasoning_completed", text: "complete reasoning" });
    lane.emit({ kind: "assistant_message_delta", text: "partial message" });
    lane.emit({ kind: "assistant_reasoning_delta", text: "partial reasoning" });
    lane.emit({ kind: "turn_end", turnOwner: "claude:test:1", pendingContent: "discard" });
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
    await collecting;
    expect(observed.filter((event) => event.type === "assistant_message_completed"))
      .toMatchObject([{ text: "complete message" }]);
    expect(observed.filter((event) => event.type === "assistant_reasoning_completed"))
      .toMatchObject([{ text: "complete reasoning" }]);
    expect(observed.filter((event) => event.type === "turn_completed")).toHaveLength(1);
  });

  it.each([undefined, "discard"] as const)("ignores unowned terminals before touching pending content (%s)", async (pendingContent) => {
    const lane = new ControlledRuntimeLane();
    const { session } = makeSession("claude", { lane });
    const observed: Array<AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>> = [];
    const collecting = (async () => { for await (const event of session.events) observed.push(event); })();
    await session.start({ id: "one", kind: "user", text: "start" });
    lane.emit({ kind: "assistant_message_delta", text: "still " });
    lane.emit({ kind: "assistant_reasoning_delta", text: "thinking " });
    lane.emit({ kind: "turn_end", turnOwner: "stale-owner", pendingContent, outcome: "interrupted" });
    lane.emit({ kind: "assistant_message_delta", text: "working" });
    lane.emit({ kind: "assistant_reasoning_delta", text: "now" });
    lane.emit({ kind: "turn_end", turnOwner: "claude:test:1", outcome: "success" });
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
    await collecting;
    expect(observed.filter((event) => event.type === "assistant_message_completed"))
      .toMatchObject([{ text: "still working" }]);
    expect(observed.filter((event) => event.type === "assistant_reasoning_completed"))
      .toMatchObject([{ text: "thinking now" }]);
    expect(observed.filter((event) => event.type === "turn_completed")).toHaveLength(1);
    expect(observed.filter((event) => event.type === "turn_completed"))
      .toMatchObject([{ result: { outcome: "success" } }]);
  });

  it("preserves an owned native interruption and drains the next queued command", async () => {
    const lane = new ControlledRuntimeLane();
    const { session } = makeSafeBoundarySession("claude", { lane });
    const observed: Array<AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>> = [];
    const collecting = (async () => { for await (const event of session.events) observed.push(event); })();
    await session.start({ id: "one", kind: "user", text: "start" });
    lane.emit({ kind: "tool_call", callId: "running", name: "Read", input: {} });
    expect(await session.send({ id: "two", kind: "user", text: "next" })).toMatchObject({ status: "queued" });
    lane.emit({ kind: "turn_end", turnOwner: "claude:test:1", outcome: "interrupted" });
    await vi.waitFor(() => expect(session.snapshot().activeTurn?.commandIds).toEqual(["two"]));
    lane.emit({ kind: "assistant_message_delta", text: "new text" });
    lane.emit({ kind: "assistant_reasoning_delta", text: "new reasoning" });
    lane.emit({ kind: "turn_end", turnOwner: "claude:test:1", outcome: "interrupted", pendingContent: "discard" });
    expect(session.snapshot().activeTurn?.commandIds).toEqual(["two"]);
    lane.emit({ kind: "turn_end", turnOwner: "claude:test:2", outcome: "success" });
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
    await collecting;
    expect(observed.filter((event) => event.type === "turn_completed"))
      .toMatchObject([{ commandIds: ["one"], result: { outcome: "interrupted" } }, { commandIds: ["two"], result: { outcome: "success" } }]);
    expect(observed.filter((event) => event.type === "assistant_message_completed")).toMatchObject([{ text: "new text" }]);
    expect(observed.filter((event) => event.type === "assistant_reasoning_completed")).toMatchObject([{ text: "new reasoning" }]);
  });

  it("drops an unfinished delta buffer when the runtime crashes before a boundary", async () => {
    const { session, driver } = makeSession("claude");
    const observed: Array<AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>> = [];
    const collecting = (async () => { for await (const event of session.events) observed.push(event); })();
    await session.start({ id: "one", kind: "user", text: "start" });
    await emit(driver, { kind: "assistant_message_delta", text: "partial" });

    driver.processes[0]!.emit("exit", 7, null);
    await session.closed;
    await collecting;

    expect(observed.filter((event) => event.type === "work_heartbeat")).toHaveLength(1);
    expect(observed.filter((event) => event.type === "assistant_message_completed")).toHaveLength(0);
  });

  it("coalesces fragment activity to one immediate heartbeat and at most one per second", async () => {
    let nowMs = 10_000;
    const lane = new ControlledRuntimeLane();
    const { session } = makeSession("claude", { lane, now: () => nowMs });
    const iterator = session.events[Symbol.asyncIterator]();
    await session.start({ id: "one", kind: "user", text: "start" });

    lane.emit({ kind: "assistant_message_delta", text: "a" });
    lane.emit({ kind: "assistant_message_delta", text: "b" });
    nowMs += 999;
    lane.emit({ kind: "assistant_reasoning_delta", text: "c" });
    nowMs += 1;
    lane.emit({ kind: "assistant_message_delta", text: "d" });
    lane.emit({ kind: "turn_end", sessionId: "vendor-session", turnOwner: "claude:test:1" });

    const events = await take(iterator as never, 8);
    expect(events.filter((event) => event.type === "work_heartbeat")).toHaveLength(2);
    for (const heartbeat of events.filter((event) => event.type === "work_heartbeat")) {
      expect(heartbeat).toEqual(expect.objectContaining({ type: "work_heartbeat", turnId: expect.any(String) }));
      expect(heartbeat).not.toHaveProperty("text");
    }
    expect(events.filter((event) => event.type === "assistant_reasoning_completed"))
      .toMatchObject([{ text: "c", truncated: false }]);
    expect(events.filter((event) => event.type === "assistant_message_completed"))
      .toMatchObject([{ text: "abd", truncated: false }]);
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("replaces matching fragments with an authoritative completed reasoning snapshot", async () => {
    const lane = new ControlledRuntimeLane();
    const { session } = makeSession("claude", { lane });
    const iterator = session.events[Symbol.asyncIterator]();
    await session.start({ id: "one", kind: "user", text: "start" });

    lane.emit({ kind: "assistant_reasoning_delta", text: "partial" });
    lane.emit({ kind: "assistant_reasoning_completed", text: "authoritative" });
    lane.emit({ kind: "turn_end", sessionId: "vendor-session", turnOwner: "claude:test:1" });

    const events = await take(iterator as never, 6);
    expect(events.filter((event) => event.type === "assistant_reasoning_completed"))
      .toMatchObject([{ text: "authoritative", truncated: false }]);
    expect(JSON.stringify(events)).not.toContain("partial");
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("bounds delta-only multibyte output at one MiB without splitting UTF-8", async () => {
    const lane = new ControlledRuntimeLane();
    const { session } = makeSession("claude", { lane });
    const iterator = session.events[Symbol.asyncIterator]();
    await session.start({ id: "one", kind: "user", text: "start" });

    lane.emit({ kind: "assistant_message_delta", text: "🙂".repeat(300_000) });
    lane.emit({ kind: "turn_end", sessionId: "vendor-session", turnOwner: "claude:test:1" });

    const events = await take(iterator as never, 6);
    const completed = events.find((event) => event.type === "assistant_message_completed");
    expect(completed).toMatchObject({ truncated: true });
    if (completed?.type !== "assistant_message_completed") throw new Error("missing completed message");
    expect(Buffer.byteLength(completed.text, "utf8")).toBeLessThanOrEqual(1_048_576);
    expect(completed.text.endsWith("🙂")).toBe(true);
    expect(completed.text).not.toContain("�");
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });
});

describe("runtime-lane admission state machine", () => {
  it("rejects a lane start without ever publishing command acceptance", async () => {
    const lane = new ControlledRuntimeLane();
    lane.startAdmission = { ok: false, reason: "vendor_rejected" };
    const { session, host } = makeSession("claude", { lane });
    const iterator = session.events[Symbol.asyncIterator]();

    await expect(session.start({ id: "one", kind: "user", text: "start" })).resolves.toMatchObject({
      status: "rejected",
      reason: "runtime_unavailable",
    });
    await expect(session.closed).resolves.toMatchObject({ outcome: "failed_to_start" });
    const events = await take(iterator as never, 99);
    expect(events.some((event) => event.type === "command_accepted" || event.type === "turn_started")).toBe(false);
    expect(events.find((event) => event.type === "command_failed")).toMatchObject({
      commandId: "one",
      error: { code: "failed_to_start" },
    });
    expect(lane.stop).toHaveBeenCalledOnce();
    expect(host.releases).toHaveLength(1);
  });

  it.each(["reset_required", "incompatible_configuration"] as const)(
    "preserves structured %s admission failures for reset and configuration UX",
    async (reason) => {
      const lane = new ControlledRuntimeLane();
      lane.startAdmission = { ok: false, reason, error: `Cursor ACP ${reason}` };
      const { session } = makeSession("cursor", { lane, resumeSessionId: "legacy-session" });
      const iterator = session.events[Symbol.asyncIterator]();

      await expect(session.start({ id: "one", kind: "user", text: "start" })).resolves.toMatchObject({
        status: "rejected",
        reason: "runtime_unavailable",
        error: { category: "configuration", code: reason, retryable: false },
      });
      await expect(session.closed).resolves.toMatchObject({
        outcome: "failed_to_start",
        error: { category: "configuration", code: reason, retryable: false },
      });
      const events = await take(iterator as never, 99);
      expect(events.find((event) => event.type === "command_failed")).toMatchObject({
        error: { category: "configuration", code: reason, retryable: false },
      });
    },
  );

  it("fails a silent authoritative admission without publishing acceptance and stops its process", async () => {
    vi.useFakeTimers();
    try {
      const { session, driver, host } = makeSession("codex-cli", {
        authoritativeOwner: true,
        promptAdmissionTimeoutMs: 25,
      });
      const iterator = session.events[Symbol.asyncIterator]();
      const starting = session.start({ id: "one", kind: "user", text: "start" });
      await vi.advanceTimersByTimeAsync(0);
      expect(driver.processes).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(25);
      await expect(starting).resolves.toMatchObject({
        status: "rejected",
        reason: "runtime_unavailable",
      });
      await expect(session.closed).resolves.toMatchObject({ outcome: "failed_to_start" });
      const events = await take(iterator as never, 99);
      expect(events.some((event) => event.type === "command_accepted" || event.type === "turn_started")).toBe(false);
      expect(events.find((event) => event.type === "command_failed")).toMatchObject({
        commandId: "one",
        error: { code: "failed_to_start" },
      });
      expect(events.find((event) => event.type === "session_failed")).toMatchObject({
        error: { code: "failed_to_start" },
      });
      expect(driver.processes[0]!.kill).toHaveBeenCalledOnce();
      expect(driver.processes[0]!.kill).toHaveBeenCalledWith("SIGTERM");
      expect(host.releases).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("orders a synchronous matching terminal after acceptance and settles the turn", async () => {
    const lane = new ControlledRuntimeLane();
    lane.onStart = (input) => {
      lane.emit({ kind: "session_init", sessionId: "vendor-session" });
      lane.emit({ kind: "turn_end", sessionId: "vendor-session", turnOwner: input.terminalOwner });
    };
    const { session } = makeSession("claude", { lane });
    const iterator = session.events[Symbol.asyncIterator]();

    await expect(session.start({ id: "one", kind: "user", text: "start" })).resolves.toMatchObject({
      status: "accepted",
      commandId: "one",
    });
    expect(session.snapshot()).toMatchObject({ state: "idle", activeTurn: undefined });
    const events = await take(iterator as never, 4);
    expect(events.map((event) => event.type)).toEqual([
      "command_accepted",
      "turn_started",
      "session_started",
      "turn_completed",
    ]);
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("diagnoses a runtime turn-owner acknowledgement that conflicts with admission", async () => {
    const lane = new ControlledRuntimeLane();
    const { session } = makeSession("claude", { lane });
    const iterator = session.events[Symbol.asyncIterator]();
    await session.start({ id: "one", kind: "user", text: "start" });

    lane.emit({ kind: "turn_owner", receipt: "different-owner" });
    const events = await take(iterator as never, 3);
    expect(events).toContainEqual(expect.objectContaining({
      type: "diagnostic",
      severity: "error",
      message: "Runtime terminal ownership did not match command admission",
    }));
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("publishes only bounded opaque native turn ids", async () => {
    const validLane = new ControlledRuntimeLane();
    const validSession = makeSession("claude", { lane: validLane }).session;
    const validIterator = validSession.events[Symbol.asyncIterator]();
    await validSession.start({ id: "one", kind: "user", text: "start" });
    validLane.emit({ kind: "turn_owner", receipt: "claude:test:1", nativeTurnId: "native-turn_7" });
    expect((await take(validIterator as never, 3)).map((event) => event.type)).toEqual([
      "command_accepted",
      "turn_started",
      "backend_turn_started",
    ]);
    await validSession.stop({ reason: "shutdown", forceAfterMs: 10 });

    const hostileLane = new ControlledRuntimeLane();
    const hostileSession = makeSession("claude", { lane: hostileLane }).session;
    const hostileIterator = hostileSession.events[Symbol.asyncIterator]();
    await hostileSession.start({ id: "one", kind: "user", text: "start" });
    hostileLane.emit({
      kind: "turn_owner",
      receipt: "claude:test:1",
      nativeTurnId: "OPENAI_API_KEY=native-secret /Users/private",
    });
    hostileLane.emit({ kind: "assistant_message_delta", text: "next safe event" });
    const hostileEvents = await take(hostileIterator as never, 3);
    expect(hostileEvents.map((event) => event.type)).toEqual(["command_accepted", "turn_started", "work_heartbeat"]);
    expect(JSON.stringify(hostileEvents)).not.toMatch(/native-secret|\/Users\/private/);
    await hostileSession.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("ignores a forged terminal owner and completes only for the admission receipt", async () => {
    const lane = new ControlledRuntimeLane();
    const { session } = makeSession("claude", { lane });
    const iterator = session.events[Symbol.asyncIterator]();
    const started = await session.start({ id: "one", kind: "user", text: "start" });
    expect(started).toMatchObject({ status: "accepted" });

    lane.emit({ kind: "turn_end", sessionId: "vendor-session", turnOwner: "owner-wrong" });
    await Promise.resolve();
    expect(session.snapshot().activeTurn).toBeDefined();
    lane.emit({ kind: "turn_end", sessionId: "vendor-session", turnOwner: "claude:test:1" });
    await Promise.resolve();
    expect(session.snapshot()).toMatchObject({ state: "idle", activeTurn: undefined });
    const events = await take(iterator as never, 4);
    expect(events.filter((event) => event.type === "turn_completed")).toHaveLength(1);
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("rejects an idle send on an existing lane without publishing acceptance", async () => {
    const lane = new ControlledRuntimeLane();
    const { session } = makeSession("claude", { lane });
    const iterator = session.events[Symbol.asyncIterator]();
    await session.start({ id: "one", kind: "user", text: "start" });
    lane.emit({ kind: "turn_end", turnOwner: "claude:test:1" });
    await Promise.resolve();
    lane.sendAdmission = { ok: false, reason: "vendor_rejected" };

    await expect(session.send({ id: "two", kind: "user", text: "next" })).resolves.toMatchObject({
      status: "rejected",
      reason: "runtime_unavailable",
    });
    await expect(session.closed).resolves.toMatchObject({ outcome: "failed_to_start" });
    const events = await take(iterator as never, 99);
    expect(events.filter((event) => event.type === "command_accepted" && event.commandId === "two")).toHaveLength(0);
    expect(events.find((event) => event.type === "command_failed" && event.commandId === "two")).toMatchObject({
      error: { code: "failed_to_start" },
    });
    expect(lane.stop).toHaveBeenCalledOnce();
  });
});

describe("logical delivery diagnostics", () => {
  it("rejects stale/mismatched admission internals and synchronous FIFO operations", async () => {
    const lane = new ControlledRuntimeLane();
    lane.startAdmission = { ok: true, acceptedAs: "prompt", receipt: "opencode:test:1" };
    const { session } = makeSession("opencode", { lane });
    await session.start({ id: "one", kind: "user", text: "start" });
    const internals = session as unknown as {
      activeTurn: { turnId: string; terminalOwner?: string };
      acceptTurnAdmission(admission: { turnId: string }, laneAdmission: LaneAdmission): void;
      enqueueLaneAdmission<T>(operation: () => Promise<T>): Promise<T>;
    };

    const activeTurn = internals.activeTurn;
    expect(() => internals.acceptTurnAdmission(
      { turnId: "stale-turn" },
      { ok: true, acceptedAs: "prompt", receipt: "stale-owner" },
    )).toThrow("stale turn");
    internals.activeTurn = activeTurn;
    expect(() => internals.acceptTurnAdmission(
      { turnId: internals.activeTurn.turnId },
      { ok: true, acceptedAs: "prompt", receipt: "different-owner" },
    )).toThrow("prepared terminal owner");
    await expect(internals.enqueueLaneAdmission(() => {
      throw new Error("synchronous admission failure");
    })).rejects.toThrow("synchronous admission failure");
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("settles physical and cancellation steering failures exactly once", async () => {
    const rejectedLane = new ControlledRuntimeLane();
    rejectedLane.startAdmission = { ok: true, acceptedAs: "prompt", receipt: "opencode:test:1" };
    const physicalFailure = {
      category: "protocol",
      code: "structured_steer_failure",
      message: "steer transport failed",
      retryable: false,
    } satisfies AgentDriverError;
    rejectedLane.sendImpl = async () => { throw physicalFailure; };
    const rejectedSession = makeSession("opencode", { lane: rejectedLane }).session;
    const rejectedIterator = rejectedSession.events[Symbol.asyncIterator]();
    await rejectedSession.start({ id: "one", kind: "user", text: "start" });
    await expect(rejectedSession.send({ id: "two", kind: "user", text: "steer" })).resolves.toMatchObject({
      status: "rejected",
      reason: "runtime_unavailable",
      error: physicalFailure,
    });
    const rejectedEvents = await take(rejectedIterator as never, 3);
    expect(rejectedEvents.filter((event) => event.type === "command_failed" && event.commandId === "two"))
      .toHaveLength(1);
    await rejectedSession.stop({ reason: "shutdown", forceAfterMs: 10 });

    const plainRejectedLane = new ControlledRuntimeLane();
    plainRejectedLane.startAdmission = { ok: true, acceptedAs: "prompt", receipt: "opencode:test:1" };
    plainRejectedLane.sendImpl = async () => { throw new Error("plain steer failure"); };
    const plainRejectedSession = makeSession("opencode", { lane: plainRejectedLane }).session;
    await plainRejectedSession.start({ id: "one", kind: "user", text: "start" });
    await expect(plainRejectedSession.send({ id: "two", kind: "user", text: "steer" })).resolves.toMatchObject({
      status: "rejected",
      reason: "runtime_unavailable",
      error: { category: "process", code: "delivery_failed" },
    });
    await plainRejectedSession.stop({ reason: "shutdown", forceAfterMs: 10 });

    const cancelledLane = new ControlledRuntimeLane();
    cancelledLane.startAdmission = { ok: true, acceptedAs: "prompt", receipt: "opencode:test:1" };
    cancelledLane.sendPromise = new Promise<LaneAdmission>(() => {});
    const { session: cancelledSession } = makeSession("opencode", { lane: cancelledLane });
    const cancelledIterator = cancelledSession.events[Symbol.asyncIterator]();
    await cancelledSession.start({ id: "one", kind: "user", text: "start" });
    const sending = cancelledSession.send({ id: "two", kind: "user", text: "steer" });
    const cancelledInternals = cancelledSession as unknown as {
      steeringDeliveries: Set<{ cancel(error: AgentDriverError): void }>;
    };
    await vi.waitFor(() => expect(cancelledInternals.steeringDeliveries.size).toBe(1));
    const cancellationFailure = {
      category: "cancelled",
      code: "structured_external_cancellation",
      message: "external cancellation",
      retryable: false,
    } satisfies AgentDriverError;
    [...cancelledInternals.steeringDeliveries][0]!.cancel(cancellationFailure);
    await expect(sending).resolves.toMatchObject({
      status: "rejected",
      reason: "runtime_unavailable",
      error: cancellationFailure,
    });
    const cancelledEvents = await take(cancelledIterator as never, 3);
    expect(cancelledEvents.filter((event) => event.type === "command_failed" && event.commandId === "two"))
      .toHaveLength(1);
    await cancelledSession.stop({ reason: "shutdown", forceAfterMs: 10 });

    const plainCancelledLane = new ControlledRuntimeLane();
    plainCancelledLane.startAdmission = { ok: true, acceptedAs: "prompt", receipt: "opencode:test:1" };
    plainCancelledLane.sendPromise = new Promise<LaneAdmission>(() => {});
    const plainCancelledSession = makeSession("opencode", { lane: plainCancelledLane }).session;
    await plainCancelledSession.start({ id: "one", kind: "user", text: "start" });
    const plainSending = plainCancelledSession.send({ id: "two", kind: "user", text: "steer" });
    const plainCancelledInternals = plainCancelledSession as unknown as {
      steeringDeliveries: Set<{ cancel(error: unknown): void }>;
    };
    await vi.waitFor(() => expect(plainCancelledInternals.steeringDeliveries.size).toBe(1));
    [...plainCancelledInternals.steeringDeliveries][0]!.cancel(new Error("plain cancellation"));
    await expect(plainSending).resolves.toMatchObject({
      status: "rejected",
      reason: "runtime_unavailable",
      error: { category: "process", code: "delivery_failed" },
    });
    await plainCancelledSession.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("uses deterministic precedence and cumulative count/total-ms metrics from logical-session facts", async () => {
    let now = 100;
    const lane = new ControlledRuntimeLane();
    const startGate = deferredValue<LaneAdmission>();
    lane.startPromise = startGate.promise;
    const { session } = makeSafeBoundarySession("claude", { lane, now: () => now });

    expect(session.snapshot().diagnostics).toEqual({
      deliveryPhase: "idle",
      turnSilence: {
        nativeIdleTimeoutMs: 300_000,
        daemonGraceMs: 60_000,
        recoveryGraceMs: 60_000,
        maxRecoveryExtensions: 1,
        normalBudgetMs: 360_000,
      },
      metrics: {
        physicalOpenCount: 0,
        turnCount: 0,
        commandAdmissionCount: 0,
        commandAdmissionLatencyTotalMs: 0,
        queueDwellCount: 0,
        queueDwellTotalMs: 0,
        sseReconnectCount: 0,
        outstandingToolUses: 0,
        anonymousOutstandingToolUses: 0,
        toolLifecycleMismatchCount: 0,
        resumeOutcome: "not_requested",
        terminalOwnerKind: "vendor_message",
      },
    });

    const starting = session.start({ id: "one", kind: "user", text: "start" });
    await Promise.resolve();
    expect(session.snapshot().diagnostics.deliveryPhase).toBe("admission_wait");
    now = 110;
    startGate.resolve({ ok: true, acceptedAs: "prompt", receipt: "claude:test:1" });
    await starting;
    expect(session.snapshot().diagnostics).toMatchObject({
      deliveryPhase: "working",
      metrics: {
        physicalOpenCount: 1,
        turnCount: 1,
        commandAdmissionCount: 1,
        commandAdmissionLatencyTotalMs: 10,
      },
    });

    lane.emit({ kind: "tool_call", name: "Read", input: {} });
    expect(session.snapshot().diagnostics.deliveryPhase).toBe("tool_wait");
    lane.emit({ kind: "review_started" });
    expect(session.snapshot().diagnostics.deliveryPhase).toBe("reviewing");
    lane.emit({ kind: "compaction_started" });
    expect(session.snapshot().diagnostics.deliveryPhase).toBe("compacting");
    lane.emit({ kind: "compaction_finished" });
    expect(session.snapshot().diagnostics.deliveryPhase).toBe("reviewing");
    lane.emit({ kind: "review_finished" });
    expect(session.snapshot().diagnostics.deliveryPhase).toBe("tool_wait");

    now = 120;
    expect(await session.send({ id: "two", kind: "user", text: "queued" })).toMatchObject({ status: "queued" });
    const sendGate = deferredValue<LaneAdmission>();
    lane.sendPromise = sendGate.promise;
    now = 135;
    lane.emit({ kind: "tool_output", name: "Read" });
    await Promise.resolve();
    expect(session.snapshot().diagnostics.deliveryPhase).toBe("steering");
    sendGate.resolve({ ok: true, acceptedAs: "steer", receipt: "claude:test:2" });
    await vi.waitFor(() => expect(session.snapshot().activeTurn?.commandIds).toEqual(["one", "two"]));
    lane.emit({ kind: "runtime_metric", name: "sse_reconnect", increment: 1 });
    const metrics = session.snapshot().diagnostics.metrics;
    expect(metrics).toMatchObject({
      physicalOpenCount: 1,
      turnCount: 1,
      commandAdmissionCount: 2,
      commandAdmissionLatencyTotalMs: 25,
      queueDwellCount: 1,
      queueDwellTotalMs: 15,
      sseReconnectCount: 1,
    });
    const numericMetrics = Object.values(metrics).filter((value): value is number => typeof value === "number");
    expect(numericMetrics.every((value) => Number.isFinite(value) && value >= 0)).toBe(true);
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("keeps in-flight steering and next-turn FIFO queues above generic work blockers", async () => {
    const steerLane = new ControlledRuntimeLane();
    steerLane.startAdmission = { ok: true, acceptedAs: "prompt", receipt: "opencode:test:1" };
    const { session: steerSession } = makeSession("opencode", { lane: steerLane });
    await steerSession.start({ id: "root", kind: "user", text: "root" });
    const steerGate = deferredValue<LaneAdmission>();
    steerLane.sendPromise = steerGate.promise;
    const steering = steerSession.send({ id: "steer", kind: "user", text: "steer" });
    await Promise.resolve();
    expect(steerSession.snapshot().diagnostics.deliveryPhase).toBe("steering");
    steerGate.resolve({ ok: true, acceptedAs: "steer", receipt: "opencode:test:2" });
    await steering;

    const queueLane = new ControlledRuntimeLane();
    queueLane.startAdmission = { ok: true, acceptedAs: "prompt", receipt: "opencode:test:1" };
    const queueCapabilities: BackendCapabilities = {
      ...capabilitiesFor("opencode"),
      midTurnDelivery: "next_turn_queue",
    };
    const { session: queueSession } = makeSession("opencode", {
      lane: queueLane,
      capabilities: queueCapabilities,
    });
    await queueSession.start({ id: "root", kind: "user", text: "root" });
    queueLane.emit({ kind: "tool_call", name: "Read", input: {} });
    expect(await queueSession.send({ id: "next", kind: "user", text: "next" })).toMatchObject({ status: "queued" });
    expect(queueSession.snapshot().diagnostics.deliveryPhase).toBe("next_turn_queued");

    await steerSession.stop({ reason: "shutdown", forceAfterMs: 10 });
    await queueSession.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("reports exact resume outcomes without exposing vendor payloads", async () => {
    const lane = new ControlledRuntimeLane();
    lane.startAdmission = { ok: true, acceptedAs: "prompt", receipt: "codex-cli:test:1" };
    lane.onStart = () => lane.emit({ kind: "session_init", sessionId: "resume-exact", acquisition: { status: "resumed", evidence: "native_api" } });
    const { session } = makeSession("codex-cli", { lane, resumeSessionId: "resume-exact" });
    expect(session.snapshot().diagnostics.metrics.resumeOutcome).toBe("pending");
    await session.start({ id: "one", kind: "user", text: "resume" });
    expect(session.snapshot().diagnostics.metrics.resumeOutcome).toBe("resumed");
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("cancels serialized in-flight steers at terminal exactly once before admitting the next idle root", async () => {
    const lane = new ControlledRuntimeLane();
    lane.startAdmission = { ok: true, acceptedAs: "prompt", receipt: "opencode:test:1" };
    const { session } = makeSession("opencode", { lane });
    const events: Array<AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>> = [];
    const collecting = (async () => { for await (const event of session.events) events.push(event as never); })();
    await session.start({ id: "one", kind: "user", text: "one" });

    const sendGate = deferredValue<LaneAdmission>();
    lane.sendPromise = sendGate.promise;
    const second = session.send({ id: "two", kind: "user", text: "two" });
    const third = session.send({ id: "three", kind: "user", text: "three" });
    await Promise.resolve();
    lane.emit({ kind: "turn_end", sessionId: "root", turnOwner: "opencode:test:1" });
    const fourth = session.send({ id: "four", kind: "user", text: "four" });
    expect(session.snapshot().diagnostics.deliveryPhase).toBe("admission_wait");
    sendGate.resolve({ ok: true, acceptedAs: "steer", receipt: "opencode:test:2" });

    await expect(second).resolves.toMatchObject({ status: "rejected" });
    await expect(third).resolves.toMatchObject({ status: "rejected" });
    await expect(fourth).resolves.toMatchObject({ status: "accepted", commandId: "four" });
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
    await collecting;
    const finals = events.filter((event) => event.type === "command_accepted" || event.type === "command_failed");
    expect(finals.map((event) => event.commandId)).toEqual(["one", "two", "three", "four"]);
    for (const id of ["one", "two", "three", "four"]) {
      expect(finals.filter((event) => event.commandId === id)).toHaveLength(1);
    }
  });

  it("reserves a new idle root ahead of busy steer on the session-wide admission FIFO", async () => {
    const lane = new ControlledRuntimeLane();
    lane.startAdmission = { ok: true, acceptedAs: "prompt", receipt: "opencode:test:1" };
    const oldSteerGate = deferredValue<LaneAdmission>();
    const newRootGate = deferredValue<LaneAdmission>();
    const newSteerGate = deferredValue<LaneAdmission>();
    const physical: Array<Pick<LaneSendInput, "mode" | "text">> = [];
    lane.sendImpl = (input) => {
      physical.push({ mode: input.mode, text: input.text });
      if (input.text === "two") return oldSteerGate.promise;
      if (input.text === "three") return newRootGate.promise;
      if (input.text === "four") return newSteerGate.promise;
      throw new Error(`unexpected lane send: ${input.text}`);
    };
    const { session } = makeSession("opencode", { lane });
    const events: Array<AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>> = [];
    const collecting = (async () => { for await (const event of session.events) events.push(event as never); })();
    await session.start({ id: "one", kind: "user", text: "one" });

    const second = session.send({ id: "two", kind: "user", text: "two" });
    await vi.waitFor(() => expect(physical).toEqual([{ mode: "busy", text: "two" }]));
    lane.emit({ kind: "turn_end", sessionId: "root", turnOwner: "opencode:test:1" });
    const third = session.send({ id: "three", kind: "user", text: "three" });
    const fourth = session.send({ id: "four", kind: "user", text: "four" });
    await expect(second).resolves.toMatchObject({ status: "rejected" });
    expect(session.snapshot().diagnostics.deliveryPhase).toBe("admission_wait");
    expect(physical).toEqual([{ mode: "busy", text: "two" }]);

    oldSteerGate.resolve({ ok: true, acceptedAs: "steer", receipt: "opencode:test:2" });
    await vi.waitFor(() => expect(physical).toEqual([
      { mode: "busy", text: "two" },
      { mode: "idle", text: "three" },
    ]));
    expect(physical.some((input) => input.text === "four")).toBe(false);

    newRootGate.resolve({ ok: true, acceptedAs: "prompt", receipt: "opencode:test:2" });
    await expect(third).resolves.toMatchObject({ status: "accepted", commandId: "three" });
    await vi.waitFor(() => expect(physical).toEqual([
      { mode: "busy", text: "two" },
      { mode: "idle", text: "three" },
      { mode: "busy", text: "four" },
    ]));
    newSteerGate.resolve({ ok: true, acceptedAs: "steer", receipt: "opencode:test:3" });
    await expect(fourth).resolves.toMatchObject({ status: "accepted", commandId: "four" });

    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
    await collecting;
    const finals = events.filter((event) => event.type === "command_accepted" || event.type === "command_failed");
    expect(finals.map((event) => event.commandId)).toEqual(["one", "two", "three", "four"]);
    for (const id of ["one", "two", "three", "four"]) {
      expect(finals.filter((event) => event.commandId === id)).toHaveLength(1);
    }
  });
});

describe("closed physical-lane tombstone", () => {
  it.each<AdapterEvent>([
    { kind: "tool_output", callId: "finished-tool", name: "shell", outcome: "success" },
    { kind: "tool_output", name: "shell", outcome: "success" },
    { kind: "compaction_finished" },
    { kind: "review_finished" },
  ])("keeps a closed persistent root idle after a delayed $kind and accepts the next prompt", async (tail) => {
    const { session, driver } = makeSession("claude");
    const first = await session.start({ id: "one", kind: "user", text: "first" });
    await emit(driver, { kind: "tool_call", callId: "finished-tool", name: "shell", input: {} });
    await emit(driver, { kind: "turn_end", sessionId: "root" });
    await emit(driver, tail);
    await emit(driver, tail);

    expect(session.snapshot()).toMatchObject({
      state: "idle",
      activeTurn: undefined,
      diagnostics: { metrics: { outstandingToolUses: 0 } },
    });
    const second = await session.send({ id: "two", kind: "user", text: "second" });
    expect(second).toMatchObject({ status: "accepted", delivery: "prompt" });
    if (first.status === "accepted" && second.status === "accepted") {
      expect(second.turnId).not.toBe(first.turnId);
    }
    expect(session.snapshot().activeTurn?.commandIds).toEqual(["two"]);
    expect(driver.processes).toHaveLength(1);
    await emit(driver, { kind: "turn_end", sessionId: "root" });
    expect(session.snapshot().state).toBe("idle");
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
    await session.closed;
  });

  it("drops every closed per-turn lane tail before it can poison the next turn boundary", async () => {
    const { session, driver } = makeSafeBoundarySession("claude", {
      execution: {
        lifetime: "turn",
        transport: { kind: "one_shot_cli", protocol: "test.one-shot.v1" },
        wakeStart: "immediate",
        terminalOwnership: "lane_generation",
      },
    });
    const iterator = session.events[Symbol.asyncIterator]();
    await session.start({ id: "a", kind: "user", text: "first" });
    await emit(driver, { kind: "turn_end", sessionId: "root" });
    await emit(driver, { kind: "tool_call", name: "late", input: {} });
    await emit(driver, { kind: "compaction_started" });
    await emit(driver, { kind: "review_started" });
    await emit(driver, { kind: "error", message: "late error" });
    await emit(driver, { kind: "internal_progress", source: "late", itemType: "tail" });
    driver.processes[0]!.emit("exit", 0, null);
    await Promise.resolve();

    const second = await session.send({ id: "b", kind: "user", text: "second" });
    expect(second).toMatchObject({ status: "queued", reason: "runtime_busy" });
    await vi.waitFor(() => expect(session.snapshot()).toMatchObject({ state: "working", activeTurn: { commandIds: ["b"] } }));
    await emit(driver, { kind: "tool_call", name: "current", input: {} });
    expect(await session.send({ id: "c", kind: "user", text: "third" })).toEqual({
      status: "queued",
      reason: "unsafe_boundary",
      commandId: "c",
    });
    await emit(driver, { kind: "tool_output", name: "current" });
    await vi.waitFor(() => {
      expect(session.snapshot()).toMatchObject({
        activeTurn: { commandIds: ["b", "c"] },
        queuedCommands: [],
      });
    });

    const observed: Array<AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>> = [];
    while (!observed.some(event => event.type === "command_accepted" && event.commandId === "c")) {
      const next = await iterator.next();
      if (next.done) break;
      observed.push(next.value);
    }
    expect(observed.filter((event) => event.type === "internal_progress")).toHaveLength(0);
    expect(observed.filter((event) => event.type === "diagnostic")).toHaveLength(0);
    expect(observed.filter((event) => event.type === "command_accepted" && event.commandId === "c"))
      .toHaveLength(1);
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("reopens only for proven same-lane root work, re-closes once, and suppresses bare duplicate terminals", async () => {
    const { session, driver } = makeSession("claude");
    const iterator = session.events[Symbol.asyncIterator]();
    const receipt = await session.start({ id: "one", kind: "user", text: "start" });
    expect(receipt).toMatchObject({ status: "accepted" });
    const turnId = receipt.status === "accepted" ? receipt.turnId : "unreachable";

    await emit(driver, { kind: "turn_end", sessionId: "root-session" });
    await emit(driver, { kind: "turn_end", sessionId: "root-session" });
    await emit(driver, {
      kind: "telemetry",
      name: "rate_limits",
      source: "tail-telemetry",
      quota: {
        status: "error",
        sourceEpoch: "AAAAAAAAAAAAAAAAAAAAAA",
        code: "unavailable",
        retryable: true,
      },
    });
    expect(session.snapshot().activeTurn).toBeUndefined();

    await emit(driver, {
      kind: "internal_progress",
      source: "root-owner",
      itemType: "post-terminal-work",
    });
    expect(session.snapshot().activeTurn).toEqual({ turnId, commandIds: ["one"] });

    await emit(driver, { kind: "turn_end", sessionId: "root-session" });
    await emit(driver, { kind: "turn_end", sessionId: "root-session" });
    expect(session.snapshot().activeTurn).toBeUndefined();

    const observed = await take(iterator as never, 7);
    expect(observed.map((event) => event.type)).toEqual([
      "command_accepted",
      "turn_started",
      "session_started",
      "turn_completed",
      "rate_limits",
      "internal_progress",
      "turn_completed",
    ]);
    expect(observed.filter((event) => event.type === "turn_completed")).toHaveLength(2);
    expect(observed.find((event) => event.type === "internal_progress")).toMatchObject({ turnId });
    expect(observed.find((event) => event.type === "rate_limits")).toMatchObject({ turnId: undefined });
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("rejects a prior receipt after the next turn starts and accepts only the new terminal owner", async () => {
    const { session, driver } = makeSession("claude");
    const first = await session.start({ id: "one", kind: "user", text: "first" });
    const firstOwner = driver.currentTerminalOwner!;
    await emit(driver, { kind: "turn_end", sessionId: "root", turnOwner: firstOwner });
    const second = await session.send({ id: "two", kind: "user", text: "second" });
    const secondOwner = driver.currentTerminalOwner!;
    await emit(driver, { kind: "turn_end", sessionId: "root", turnOwner: firstOwner });
    expect(session.snapshot().activeTurn?.turnId).toBe(second.status === "accepted" ? second.turnId : "unreachable");
    await emit(driver, { kind: "turn_end", sessionId: "root", turnOwner: secondOwner });
    expect(session.snapshot().activeTurn).toBeUndefined();
    expect(first.status).toBe("accepted");
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("does not reopen a tombstone for a different physical owner or generation", async () => {
    const { session, driver } = makeSession("claude");
    await session.start({ id: "one", kind: "user", text: "first" });
    await emit(driver, { kind: "turn_end", sessionId: "root" });
    const reopened = (session as any).reopenClosedLaneForWork(
      { kind: "assistant_message_completed", text: "stale" },
      new SdkLane({ prompt: async () => {}, steer: async () => {} }, "other"),
      99,
    );
    expect(reopened).toBeUndefined();
    expect(session.snapshot().activeTurn).toBeUndefined();
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("does not let post-terminal content fragments reopen or heartbeat a closed root turn", async () => {
    const { session, driver } = makeSession("claude");
    const observed: Array<AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>> = [];
    const collecting = (async () => { for await (const event of session.events) observed.push(event); })();
    await session.start({ id: "one", kind: "user", text: "first" });
    await emit(driver, { kind: "turn_end", sessionId: "root" });
    await emit(driver, { kind: "assistant_message_delta", text: "late" });
    await emit(driver, { kind: "assistant_reasoning_delta", text: "late reasoning" });

    expect(session.snapshot().activeTurn).toBeUndefined();
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
    await collecting;
    expect(observed.filter((event) => event.type === "work_heartbeat")).toHaveLength(0);
    expect(observed.filter((event) => event.type === "assistant_message_completed")).toHaveLength(0);
    expect(observed.filter((event) => event.type === "assistant_reasoning_completed")).toHaveLength(0);
  });
});

it("returns not_running when an SDK lane declines interrupt without disturbing the active turn", async () => {
  const { session } = makeSession("pi");
  const started = await session.start({ id: "one", kind: "user", text: "first" });
  expect(await session.interrupt({ requestId: "no-op", reason: "test" })).toEqual({ status: "not_running" });
  expect(session.snapshot().activeTurn?.turnId).toBe(started.status === "accepted" ? started.turnId : "unreachable");
  await session.stop({ reason: "shutdown", forceAfterMs: 10 });
});

describe("backend-owned delivery behavior", () => {
  it("writes AGENTS.md and the CLAUDE.md alias for non-empty instructions", async () => {
    const workingDirectory = mkdtempSync(join(tmpdir(), "agent-driver-instructions-"));
    try {
      const { session } = makeSession("claude", { workingDirectory, instructions: "Be useful." });
      await session.start({ id: "one", kind: "user", text: "start" });
      expect(readFileSync(join(workingDirectory, "AGENTS.md"), "utf8")).toBe("Be useful.");
      expect(lstatSync(join(workingDirectory, "CLAUDE.md")).isSymbolicLink()).toBe(true);
      await session.stop({ reason: "shutdown", forceAfterMs: 10 });
    } finally {
      rmSync(workingDirectory, { recursive: true, force: true });
    }
  });

  it.each(["claude", "codex-cli"] as const)("%s queues mid-turn and flushes at a safe boundary", async (backend) => {
    const { session, driver } = makeSafeBoundarySession(backend);
    await session.start({ id: "one", kind: "user", text: "start" });
    await emit(driver, { kind: "compaction_started" });
    expect(await session.send({ id: "two", kind: "user", text: "follow" })).toEqual({ status: "queued", reason: "unsafe_boundary", commandId: "two" });
    expect(session.snapshot().queuedCommands).toEqual([{ commandId: "two", kind: "user" }]);
    expect(driver.writes).toEqual([]);
    await emit(driver, { kind: "compaction_finished" });
    expect(driver.writes).toEqual(["follow"]);
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it.each(["claude", "codex-cli"] as const)("%s preserves FIFO and distinct ids for identical queued text", async (backend) => {
    const { session, driver } = makeSafeBoundarySession(backend);
    const iterator = session.events[Symbol.asyncIterator]();
    await session.start({ id: "one", kind: "user", text: "start" });
    await emit(driver, { kind: "compaction_started" });
    expect(await session.send({ id: "same-a", kind: "user", text: "same" })).toMatchObject({ status: "queued" });
    expect(await session.send({ id: "same-b", kind: "user", text: "same" })).toMatchObject({ status: "queued" });
    await emit(driver, { kind: "compaction_finished" });
    expect(driver.writes).toEqual(["same\n\nsame"]);
    const accepted: string[] = [];
    while (accepted.length < 2) {
      const next = await iterator.next();
      if (next.done) break;
      if (next.value.type === "command_accepted" && next.value.commandId.startsWith("same-")) {
        accepted.push(next.value.commandId);
      }
    }
    expect(accepted).toEqual(["same-a", "same-b"]);
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it.each(["claude", "codex-cli"] as const)("%s flushes a message that arrives at an already-safe boundary", async (backend) => {
    const { session, driver } = makeSafeBoundarySession(backend);
    const iterator = session.events[Symbol.asyncIterator]();
    await session.start({ id: "one", kind: "user", text: "start" });

    expect(await session.send({ id: "two", kind: "user", text: "follow" })).toEqual({
      status: "queued",
      reason: "unsafe_boundary",
      commandId: "two",
    });
    await vi.waitFor(() => expect(driver.writes).toEqual(["follow"]));
    expect(session.snapshot()).toMatchObject({
      activeTurn: { commandIds: ["one", "two"] },
      queuedCommands: [],
    });
    const events = await take(iterator as never, 4);
    expect(events.filter((event) => event.type === "command_accepted" && event.commandId === "two"))
      .toHaveLength(1);
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("keeps a safe-boundary command queued when Grok reports busy and starts it after the root terminal", async () => {
    const lane = new ControlledRuntimeLane();
    lane.startAdmission = { ok: true, acceptedAs: "prompt", receipt: "grok:test:1" };
    const sends: LaneSendInput[] = [];
    lane.sendImpl = async (input) => {
      sends.push(input);
      return input.mode === "busy"
        ? { ok: false, reason: "runtime_busy" }
        : { ok: true, acceptedAs: "prompt", receipt: input.terminalOwner! };
    };
    const { session } = makeSession("grok", { lane });
    await expect(session.start({ id: "one", kind: "user", text: "start" })).resolves.toMatchObject({ status: "accepted" });
    expect(await session.send({ id: "two", kind: "user", text: "follow" })).toEqual({
      status: "queued",
      reason: "unsafe_boundary",
      commandId: "two",
    });
    await vi.waitFor(() => expect(sends).toHaveLength(1));
    expect(session.snapshot().queuedCommands).toEqual([{ commandId: "two", kind: "user" }]);

    lane.emit({ kind: "turn_end", sessionId: "grok-session", turnOwner: "grok:test:1" });
    await vi.waitFor(() => expect(sends).toHaveLength(2));
    expect(sends[1]).toMatchObject({ text: "follow", mode: "idle" });
    expect(session.snapshot().queuedCommands).toEqual([]);
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("flushes a safe-boundary message queued while the persistent lane is still starting", async () => {
    const { session, driver } = makeSafeBoundarySession("claude");
    const gate = deferred();
    driver.spawnGate = gate.promise;
    const starting = session.start({ id: "one", kind: "user", text: "start" });
    await Promise.resolve();
    expect(await session.send({ id: "two", kind: "user", text: "follow" })).toEqual({
      status: "queued",
      reason: "unsafe_boundary",
      commandId: "two",
    });
    gate.resolve();
    await expect(starting).resolves.toMatchObject({ status: "accepted" });
    await vi.waitFor(() => expect(driver.writes).toEqual(["follow"]));
    expect(session.snapshot()).toMatchObject({
      activeTurn: { commandIds: ["one", "two"] },
      queuedCommands: [],
    });
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("starts OpenCode immediately and admits later system/user input as FIFO steers", async () => {
    const { session, driver } = makeSession("opencode");
    const iterator = session.events[Symbol.asyncIterator]();
    expect(await session.start({ id: "system-a", kind: "system", text: "a" })).toMatchObject({ status: "accepted", delivery: "prompt" });
    expect(await session.send({ id: "system-b", kind: "system", text: "b" })).toMatchObject({ status: "accepted", delivery: "steer" });
    expect(await session.send({ id: "user", kind: "user", text: "go" })).toMatchObject({ status: "accepted", delivery: "steer" });
    const events = await take(iterator as never, 4);
    expect(events.filter((event) => event.type === "command_accepted").map((event) => event.commandId))
      .toEqual(["system-a", "system-b", "user"]);
    expect(session.snapshot().activeTurn).toMatchObject({ commandIds: ["system-a", "system-b", "user"] });
    expect(driver.writes).toEqual(["b", "go"]);
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it.each(["cursor", "opencode", "pi"] as const)(
    "%s keeps immediate steering while a tool is active",
    async (backend) => {
      const { session, driver } = makeSession(backend);
      await session.start({ id: "one", kind: "user", text: "start" });
      await emit(driver, { kind: "tool_call", callId: "tool-one", name: "one", input: {} });

      await expect(session.send({ id: "two", kind: "user", text: "follow" })).resolves.toMatchObject({
        status: "accepted",
        delivery: "steer",
      });
      if (backend === "pi") {
        expect(driver.sdkHandle!.steer).toHaveBeenCalledWith("follow");
      } else {
        expect(driver.writes).toEqual(["follow"]);
      }
      await session.stop({ reason: "shutdown", forceAfterMs: 10 });
    },
  );

  it("derives deferred first-message behavior from the adapter execution declaration", async () => {
    const { session, driver } = makeSession("cursor", {
      execution: {
        lifetime: "turn",
        transport: { kind: "one_shot_cli", protocol: "test.deferred.v1" },
        wakeStart: "deferred",
        terminalOwnership: "lane_generation",
      },
    });
    expect(await session.start({ id: "system", kind: "system", text: "standing" })).toEqual({
      status: "queued",
      reason: "waiting_for_message",
      commandId: "system",
    });
    expect(driver.processes).toHaveLength(0);
    expect(await session.send({ id: "user", kind: "user", text: "go" })).toMatchObject({ status: "accepted" });
    expect(driver.processes).toHaveLength(1);
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("reuses an open SDK lane for the next physical turn", async () => {
    const { session, driver } = makeSession("pi");
    await session.start({ id: "one", kind: "user", text: "start" });
    await emit(driver, { kind: "turn_end", sessionId: "sdk-session" });
    expect(await session.send({ id: "two", kind: "user", text: "next" })).toMatchObject({
      status: "accepted",
      commandId: "two",
    });
    expect(driver.sdkHandle!.prompt).toHaveBeenCalledTimes(2);
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("reports an adapter interrupt rejection without changing the active turn", async () => {
    const { session, driver } = makeSession("pi");
    await session.start({ id: "one", kind: "user", text: "start" });
    driver.failAbort = new Error("abort rejected");
    driver.sdkHandle!.isStreaming = true;
    expect(await session.interrupt({ requestId: "interrupt", reason: "user" })).toMatchObject({
      status: "failed",
      error: { code: "interrupt_failed" },
    });
    expect(session.snapshot().activeTurn?.commandIds).toEqual(["one"]);
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("normalizes progress, diagnostics, telemetry, and circular telemetry details", async () => {
    const { session, driver } = makeSession("pi");
    const iterator = session.events[Symbol.asyncIterator]();
    await session.start({ id: "one", kind: "user", text: "start" });
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await emit(driver, { kind: "internal_progress", source: "pi", itemType: "working", payloadBytes: 12 });
    await emit(driver, { kind: "runtime_diagnostic", severity: "notice", source: "pi", message: "heads up" });
    await emit(driver, {
      kind: "telemetry",
      name: "token_usage",
      source: "pi",
      usage: { input: 90, output: 24, cache: null },
      model: "claude-sonnet-4-6",
      byModel: [{ model: "claude-sonnet-4-6", usage: { input: 90, output: 24, cache: null } }],
      identity: { source: "native:session", index: 0, occurredAt: "2026-10-04T08:00:00Z" },
      attrs: circular,
    } as never);
    await emit(driver, {
      kind: "telemetry",
      name: "rate_limits",
      source: "pi",
      quota: {
        status: "error",
        sourceEpoch: "AAAAAAAAAAAAAAAAAAAAAA",
        code: "unavailable",
        retryable: false,
      },
    });
    await emit(driver, { kind: "telemetry", name: "token_usage_status", source: "native", status: "unavailable" });
    const events = await take(iterator as never, 8);
    expect(events.map((event) => event.type)).toEqual([
      "command_accepted",
      "turn_started",
      "session_started",
      "internal_progress",
      "diagnostic",
      "token_usage",
      "rate_limits",
      "token_usage_status",
    ]);
    expect(events[4]).toMatchObject({ severity: "info", message: "heads up" });
    expect(events[5]).toMatchObject({
      usage: { input: 90, output: 24, cache: null },
      model: "claude-sonnet-4-6",
      byModel: [{ model: "claude-sonnet-4-6", usage: { input: 90, output: 24, cache: null } }],
      identity: { source: "native:session", index: 0 },
    });
    expect(events[7]).toMatchObject({ type: "token_usage_status", status: "unavailable" });
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("forwards process stderr as raw output and a warning diagnostic", async () => {
    const { session, driver, host } = makeSession("claude");
    const iterator = session.events[Symbol.asyncIterator]();
    await session.start({ id: "one", kind: "user", text: "start" });
    driver.processes[0]!.stderr.write("warning text\n");
    await Promise.resolve();
    const events = await take(iterator as never, 3);
    expect(events.at(-1)).toMatchObject({ type: "diagnostic", severity: "warning", message: "warning text" });
    expect(host.rawOutput.at(-1)).toMatchObject({ stream: "stderr", text: "warning text" });
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("fails every still-queued command when the session stops", async () => {
    const { session, driver } = makeSafeBoundarySession("claude");
    const iterator = session.events[Symbol.asyncIterator]();
    await session.start({ id: "one", kind: "user", text: "start" });
    await emit(driver, { kind: "compaction_started" });
    await session.send({ id: "two", kind: "user", text: "follow" });
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
    const events = await take(iterator as never, 6);
    expect(events.filter((event) => event.type === "command_failed")).toMatchObject([
      { commandId: "two", error: { code: "session_stopping" } },
    ]);
  });

  it("emits command_failed for every safe-boundary delivery rejection", async () => {
    const { session, driver } = makeSafeBoundarySession("claude");
    const iterator = session.events[Symbol.asyncIterator]();
    await session.start({ id: "one", kind: "user", text: "start" });
    await emit(driver, { kind: "compaction_started" });
    await session.send({ id: "two", kind: "user", text: "follow two" });
    await session.send({ id: "three", kind: "user", text: "follow three" });
    driver.rejectWrites = true;
    await emit(driver, { kind: "compaction_finished" });
    const events = await take(iterator as never, 8);
    expect(events.filter((event) => event.type === "command_failed").map((event) => event.commandId))
      .toEqual(["two", "three"]);
    expect(session.snapshot().queuedCommands).toEqual([]);
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("single-flights same-tick safe boundaries and delivers queued commands exactly once in FIFO order", async () => {
    const { session, driver } = makeSafeBoundarySession("claude");
    const iterator = session.events[Symbol.asyncIterator]();
    await session.start({ id: "one", kind: "user", text: "start" });
    await emit(driver, { kind: "compaction_started" });
    await session.send({ id: "two", kind: "user", text: "follow two" });
    await session.send({ id: "three", kind: "user", text: "follow three" });
    emitNow(driver, { kind: "compaction_finished" });
    emitNow(driver, { kind: "review_finished" });
    const events = await take(iterator as never, 9);
    expect(driver.writes).toEqual(["follow two\n\nfollow three"]);
    expect(events.filter((event) => event.type === "command_accepted").map((event) => event.commandId))
      .toEqual(["one", "two", "three"]);
    expect(session.snapshot()).toMatchObject({
      activeTurn: { commandIds: ["one", "two", "three"] },
      queuedCommands: [],
    });
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("single-flights same-tick rejected safe boundaries and fails each queued command exactly once", async () => {
    const { session, driver } = makeSafeBoundarySession("claude");
    const iterator = session.events[Symbol.asyncIterator]();
    await session.start({ id: "one", kind: "user", text: "start" });
    await emit(driver, { kind: "compaction_started" });
    await session.send({ id: "two", kind: "user", text: "follow two" });
    await session.send({ id: "three", kind: "user", text: "follow three" });
    driver.rejectWrites = true;
    emitNow(driver, { kind: "compaction_finished" });
    emitNow(driver, { kind: "review_finished" });
    const events = await take(iterator as never, 9);
    expect(driver.writes).toEqual(["follow two\n\nfollow three"]);
    expect(events.filter((event) => event.type === "command_failed").map((event) => event.commandId))
      .toEqual(["two", "three"]);
    expect(session.snapshot()).toMatchObject({
      activeTurn: { commandIds: ["one"] },
      queuedCommands: [],
    });
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("coalesces queued next-turn messages into one turn while preserving all commandIds and byte cap", async () => {
    const lane = new ControlledRuntimeLane();
    lane.startAdmission = { ok: true, acceptedAs: "prompt", receipt: "opencode:test:1" };
    const sent: Array<{ mode: string; text: string; inputIds: string[] }> = [];
    lane.sendImpl = async (input) => {
      sent.push({
        mode: input.mode,
        text: input.text,
        inputIds: (input.inputs ?? []).map((ref) => ref.commandId),
      });
      return { ok: true, acceptedAs: "prompt", receipt: `opencode:test:${sent.length + 1}` };
    };
    const { session } = makeSession("opencode", {
      lane,
      capabilities: { ...capabilitiesFor("opencode"), midTurnDelivery: "next_turn_queue" },
    });
    const observed: Array<AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>> = [];
    const collecting = (async () => { for await (const event of session.events) observed.push(event as never); })();

    await session.start({ id: "root", kind: "user", text: "root" });
    const bigA = "a".repeat(40 * 1024);
    const bigB = "b".repeat(40 * 1024);
    await expect(session.send({ id: "w1", kind: "user", text: "webhook 1" })).resolves.toMatchObject({ status: "queued" });
    await expect(session.send({ id: "w2", kind: "user", text: bigA })).resolves.toMatchObject({ status: "queued" });
    await expect(session.send({ id: "w3", kind: "user", text: bigB })).resolves.toMatchObject({ status: "queued" });

    lane.emit({ kind: "turn_end", turnOwner: "opencode:test:1", outcome: "success" });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({
      mode: "idle",
      text: `webhook 1\n\n${bigA}`,
      inputIds: ["w1", "w2"],
    });
    expect(session.snapshot()).toMatchObject({
      activeTurn: { commandIds: ["w1", "w2"] },
      queuedCommands: [{ commandId: "w3", kind: "user" }],
    });

    lane.emit({ kind: "turn_end", turnOwner: "opencode:test:2", outcome: "success" });
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toEqual({
      mode: "idle",
      text: bigB,
      inputIds: ["w3"],
    });
    lane.emit({ kind: "turn_end", turnOwner: "opencode:test:3", outcome: "success" });

    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
    await collecting;
    expect(observed.filter((e) => e.type === "command_accepted").map((e) => e.commandId))
      .toEqual(["root", "w1", "w2", "w3"]);
    expect(observed.filter((e) => e.type === "turn_completed").map((e) => e.commandIds))
      .toEqual([["root"], ["w1", "w2"], ["w3"]]);
  });

  it("stops safe-boundary batching before a next_turn item and coalesces remaining items on the next turn", async () => {
    const lane = new ControlledRuntimeLane();
    lane.startAdmission = { ok: true, acceptedAs: "prompt", receipt: "grok:test:1" };
    const sent: Array<{ mode: string; text: string; inputIds: string[] }> = [];
    lane.sendImpl = async (input) => {
      sent.push({
        mode: input.mode,
        text: input.text,
        inputIds: (input.inputs ?? []).map((ref) => ref.commandId),
      });
      return {
        ok: true,
        acceptedAs: input.mode === "busy" ? "steer" : "prompt",
        receipt: input.mode === "busy" ? "grok:test:1" : "grok:test:2",
      };
    };
    const { session } = makeSafeBoundarySession("grok", { lane });
    await session.start({ id: "root", kind: "user", text: "root" });
    lane.emit({ kind: "compaction_started" });
    await session.send({ id: "s1", kind: "user", text: "steer 1" });
    await session.send({ id: "s2", kind: "user", text: "steer 2" });
    await session.send({ id: "n1", kind: "user", text: "next 1", delivery: "next_turn" });
    await session.send({ id: "n2", kind: "user", text: "next 2" });

    lane.emit({ kind: "compaction_finished" });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({
      mode: "busy",
      text: "steer 1\n\nsteer 2",
      inputIds: ["s1", "s2"],
    });
    expect(session.snapshot().queuedCommands.map((q) => q.commandId)).toEqual(["n1", "n2"]);

    lane.emit({ kind: "turn_end", turnOwner: "grok:test:1", outcome: "success" });
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toEqual({
      mode: "idle",
      text: "next 1\n\nnext 2",
      inputIds: ["n1", "n2"],
    });
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("coalesces burst steers waiting behind an in-flight lane admission into one steer send", async () => {
    const lane = new ControlledRuntimeLane();
    lane.startAdmission = { ok: true, acceptedAs: "prompt", receipt: "codex-cli:test:1" };
    const firstSteerGate = deferredValue<LaneAdmission>();
    const sent: Array<{ mode: string; text: string; inputIds: string[] }> = [];
    lane.sendImpl = (input) => {
      sent.push({
        mode: input.mode,
        text: input.text,
        inputIds: (input.inputs ?? []).map((ref) => ref.commandId),
      });
      if (sent.length === 1) return firstSteerGate.promise;
      return Promise.resolve({ ok: true, acceptedAs: "steer", receipt: "codex-cli:test:1" });
    };
    const { session } = makeSession("codex-cli", { lane });
    await session.start({ id: "root", kind: "user", text: "root" });

    const p2 = session.send({ id: "two", kind: "user", text: "webhook 1" });
    const p3 = session.send({ id: "three", kind: "user", text: "webhook 2" });
    const p4 = session.send({ id: "four", kind: "user", text: "calendar 1" });
    const p5 = session.send({ id: "five", kind: "user", text: "unread wake" });
    expect(sent).toEqual([{ mode: "busy", text: "webhook 1", inputIds: ["two"] }]);

    firstSteerGate.resolve({ ok: true, acceptedAs: "steer", receipt: "codex-cli:test:1" });
    await expect(Promise.all([p2, p3, p4, p5])).resolves.toEqual([
      expect.objectContaining({ status: "accepted", delivery: "steer", commandId: "two" }),
      expect.objectContaining({ status: "accepted", delivery: "steer", commandId: "three" }),
      expect.objectContaining({ status: "accepted", delivery: "steer", commandId: "four" }),
      expect.objectContaining({ status: "accepted", delivery: "steer", commandId: "five" }),
    ]);
    expect(sent).toEqual([
      { mode: "busy", text: "webhook 1", inputIds: ["two"] },
      { mode: "busy", text: "webhook 2\n\ncalendar 1\n\nunread wake", inputIds: ["three", "four", "five"] },
    ]);
    expect(session.snapshot().activeTurn?.commandIds).toEqual(["root", "two", "three", "four", "five"]);
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("cancels an in-flight safe-boundary admission once before a same-tick terminal stop", async () => {
    const { session, driver } = makeSafeBoundarySession("claude");
    const iterator = session.events[Symbol.asyncIterator]();
    await session.start({ id: "one", kind: "user", text: "start" });
    await emit(driver, { kind: "compaction_started" });
    await session.send({ id: "two", kind: "user", text: "follow two" });
    emitNow(driver, { kind: "compaction_finished" });
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
    const events = await take(iterator as never, 99);
    const admission = events.filter((event) =>
      (event.type === "command_accepted" || event.type === "command_failed")
      && event.commandId === "two"
    );
    expect(driver.writes).toEqual(["follow two"]);
    expect(admission).toMatchObject([{
      type: "command_failed",
      commandId: "two",
      error: { code: "session_stopping" },
    }]);
    expect(events.findIndex((event) => event === admission[0]))
      .toBeLessThan(events.findIndex((event) => event.type === "turn_completed"));
    expect(events.find((event) => event.type === "turn_completed"))
      .toMatchObject({ commandIds: ["one"] });
    expect(events.findIndex((event) => event.type === "turn_completed"))
      .toBeLessThan(events.findIndex((event) => event.type === "session_closed"));
  });

  it("keeps stop bounded when a safe-boundary continuation never settles", async () => {
    const { session } = makeSession("claude");
    await session.start({ id: "one", kind: "user", text: "start" });
    Object.assign(session, { safeBoundaryFlush: new Promise<void>(() => {}) });
    const stopped = await Promise.race([
      session.stop({ reason: "shutdown", forceAfterMs: 10 }),
      new Promise<"timed_out">((resolve) => setTimeout(() => resolve("timed_out"), 50)),
    ]);
    expect(stopped).toMatchObject({ status: "accepted" });
    await expect(session.closed).resolves.toMatchObject({ outcome: "stopped" });
  });

  it("fails an in-flight boundary command before a same-tick turn completion", async () => {
    const { session, driver } = makeSafeBoundarySession("claude");
    const iterator = session.events[Symbol.asyncIterator]();
    await session.start({ id: "one", kind: "user", text: "start" });
    await emit(driver, { kind: "compaction_started" });
    await session.send({ id: "two", kind: "user", text: "follow two" });
    emitNow(driver, { kind: "compaction_finished" });
    emitNow(driver, { kind: "turn_end" });
    const events = await take(iterator as never, 7);
    const admission = events.filter((event) =>
      (event.type === "command_accepted" || event.type === "command_failed")
      && event.commandId === "two"
    );
    expect(driver.writes).toEqual(["follow two"]);
    expect(admission).toMatchObject([{
      type: "command_failed",
      commandId: "two",
      error: { code: "turn_completed_before_command_acceptance" },
    }]);
    expect(events.findIndex((event) => event === admission[0]))
      .toBeLessThan(events.findIndex((event) => event.type === "turn_completed"));
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("settles a rejected in-flight boundary command once before same-tick turn completion", async () => {
    const { session, driver } = makeSafeBoundarySession("claude");
    const iterator = session.events[Symbol.asyncIterator]();
    await session.start({ id: "one", kind: "user", text: "start" });
    await emit(driver, { kind: "compaction_started" });
    await session.send({ id: "two", kind: "user", text: "follow two" });
    driver.rejectWrites = true;
    emitNow(driver, { kind: "compaction_finished" });
    emitNow(driver, { kind: "turn_end" });
    const events = await take(iterator as never, 7);
    const admission = events.filter((event) =>
      (event.type === "command_accepted" || event.type === "command_failed")
      && event.commandId === "two"
    );
    expect(driver.writes).toEqual(["follow two"]);
    expect(admission).toMatchObject([{
      type: "command_failed",
      commandId: "two",
      error: { code: "turn_completed_before_command_acceptance" },
    }]);
    expect(events.findIndex((event) => event === admission[0]))
      .toBeLessThan(events.findIndex((event) => event.type === "turn_completed"));
    expect(events.find((event) => event.type === "turn_completed"))
      .toMatchObject({ commandIds: ["one"] });
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("allows a fresh retry attemptId after turn_completed_before_command_acceptance on the same session", async () => {
    const { session, driver } = makeSafeBoundarySession("claude");
    await session.start({ id: "one", kind: "user", text: "start" });
    await emit(driver, { kind: "compaction_started" });
    await session.send({ id: "two", kind: "user", text: "follow two" });
    driver.rejectWrites = true;
    emitNow(driver, { kind: "compaction_finished" });
    emitNow(driver, { kind: "turn_end" });
    await vi.waitFor(() => expect(session.snapshot().state).toBe("idle"));

    driver.rejectWrites = false;
    const retry = await session.send({
      id: "two",
      attemptId: "two-retry-1",
      kind: "user",
      text: "follow two refreshed",
    });
    expect(retry.status).not.toBe("rejected");
    await vi.waitFor(() => expect(driver.writes).toEqual(["follow two", "follow two refreshed"]));
    expect(session.snapshot()).toMatchObject({ activeTurn: { commandIds: ["two"] }, queuedCommands: [] });

    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("does not start the next turn while a cancelled boundary send is still physically in flight", async () => {
    const { session, driver } = makeSafeBoundarySession("claude");
    await session.start({ id: "one", kind: "user", text: "start" });
    await emit(driver, { kind: "compaction_started" });
    const internals = session as unknown as {
      sendLane(text: string, mode: "busy" | "idle"): Promise<unknown>;
    };
    const sendLane = internals.sendLane.bind(session);
    let settleBoundary = () => {};
    const boundary = new Promise<void>((resolve) => { settleBoundary = resolve; });
    const startedBoundaryWrites: string[] = [];
    vi.spyOn(internals, "sendLane").mockImplementation((text, mode) => {
      if (mode === "busy") {
        startedBoundaryWrites.push(text);
        return boundary;
      }
      return sendLane(text, mode);
    });
    await session.send({ id: "two", kind: "user", text: "follow two" });
    emitNow(driver, { kind: "compaction_finished" });
    await session.send({ id: "three", kind: "user", text: "follow three" });
    emitNow(driver, { kind: "turn_end" });
    await Promise.resolve();
    expect(startedBoundaryWrites).toEqual(["follow two"]);
    expect(driver.writes).toEqual([]);
    expect(session.snapshot()).toMatchObject({ state: "idle", queuedCommands: [{ commandId: "three" }] });
    settleBoundary();
    await boundary;
    await vi.waitFor(() => expect(driver.writes).toEqual(["follow three"]));
    expect(session.snapshot()).toMatchObject({ activeTurn: { commandIds: ["three"] }, queuedCommands: [] });
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it.each(["claude", "codex-cli"] as const)(
    "%s flushes at the first valid tool output while another tool remains active",
    async (backend) => {
      const { session, driver } = makeSafeBoundarySession(backend);
      await session.start({ id: "one", kind: "user", text: "start" });
      await emit(driver, { kind: "tool_call", callId: "tool-one", name: "one", input: {} });
      await emit(driver, { kind: "tool_call", callId: "tool-two", name: "two", input: {} });
      await session.send({ id: "two", kind: "user", text: "follow" });
      await emit(driver, { kind: "tool_output", callId: "tool-one", name: "one" });
      expect(driver.writes).toEqual(["follow"]);
      expect(session.snapshot().diagnostics.metrics.outstandingToolUses).toBe(1);
      await emit(driver, { kind: "tool_output", callId: "tool-two", name: "two" });
      expect(driver.writes).toEqual(["follow"]);
      await session.stop({ reason: "shutdown", forceAfterMs: 10 });
    },
  );

  it("closes the boundary latch again when a later tool starts", async () => {
    const { session, driver } = makeSafeBoundarySession("codex-cli");
    await session.start({ id: "one", kind: "user", text: "start" });
    await emit(driver, { kind: "tool_call", callId: "tool-one", name: "one", input: {} });
    await session.send({ id: "two", kind: "user", text: "first follow" });
    await emit(driver, { kind: "tool_output", callId: "tool-one", name: "one" });
    await vi.waitFor(() => expect(driver.writes).toEqual(["first follow"]));

    await emit(driver, { kind: "tool_call", callId: "tool-two", name: "two", input: {} });
    await session.send({ id: "three", kind: "user", text: "second follow" });
    expect(driver.writes).toEqual(["first follow"]);
    await emit(driver, { kind: "tool_output", callId: "tool-two", name: "two" });
    await vi.waitFor(() => expect(driver.writes).toEqual(["first follow", "second follow"]));
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("deduplicates replayed identified tool starts and ignores unmatched finishes", async () => {
    const { session, driver } = makeSafeBoundarySession("claude");
    const observed: Array<AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>> = [];
    const collecting = (async () => { for await (const event of session.events) observed.push(event); })();
    await session.start({ id: "one", kind: "user", text: "start" });
    await emit(driver, { kind: "tool_call", callId: "call-1", name: "Read", input: {} });
    await emit(driver, { kind: "tool_call", callId: "call-1", name: "Read", input: {} });
    await emit(driver, { kind: "tool_output", callId: "unknown", name: "Read" });
    await emit(driver, { kind: "tool_output", name: "Read" });
    await session.send({ id: "two", kind: "user", text: "follow" });

    expect(driver.writes).toEqual([]);
    expect(session.snapshot().diagnostics).toMatchObject({
      deliveryPhase: "tool_wait",
      metrics: {
        outstandingToolUses: 1,
        anonymousOutstandingToolUses: 0,
        toolLifecycleMismatchCount: 3,
      },
    });

    await emit(driver, { kind: "tool_output", callId: "call-1", name: "Read" });
    await vi.waitFor(() => expect(driver.writes).toEqual(["follow"]));
    expect(session.snapshot().diagnostics.metrics.outstandingToolUses).toBe(0);
    expect(observed.filter((event) => event.type === "tool_started")).toHaveLength(1);
    expect(observed.filter((event) => event.type === "tool_finished")).toHaveLength(1);
    expect(observed.find((event) => event.type === "tool_started")).toMatchObject({ callId: "call-1" });
    expect(observed.find((event) => event.type === "tool_finished")).toMatchObject({ callId: "call-1" });
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
    await collecting;
  });

  it("does not let an unattributable lifecycle event create a future tool blocker", async () => {
    const lane = new ControlledRuntimeLane();
    lane.startAdmission = { ok: true, acceptedAs: "prompt", receipt: "codex-cli:test:1" };
    const { session } = makeSession("codex-cli", { lane });

    (session as any).onAdapterEvent(
      { kind: "tool_call", callId: "orphan", name: "browser", input: {} },
      lane,
      0,
    );
    (session as any).onAdapterEvent(
      { kind: "tool_output", callId: "orphan", name: "browser" },
      lane,
      0,
    );
    expect(session.snapshot().diagnostics).toMatchObject({
      deliveryPhase: "idle",
      metrics: { outstandingToolUses: 0, toolLifecycleMismatchCount: 2 },
    });

    await session.start({ id: "one", kind: "user", text: "start" });
    expect(session.snapshot().diagnostics.deliveryPhase).toBe("working");
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("flushes after review finishes but not while review is active", async () => {
    const { session, driver } = makeSafeBoundarySession("codex-cli");
    await session.start({ id: "one", kind: "user", text: "start" });
    await emit(driver, { kind: "review_started" });
    await session.send({ id: "two", kind: "user", text: "follow" });
    expect(driver.writes).toEqual([]);
    await emit(driver, { kind: "review_finished" });
    expect(driver.writes).toEqual(["follow"]);
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("projects ordinary compaction and runtime diagnostics for the active turn", async () => {
    const { session, driver } = makeSession("codex-cli");
    const iterator = session.events[Symbol.asyncIterator]();
    await session.start({ id: "one", kind: "user", text: "start" });
    await emit(driver, { kind: "compaction_started" });
    await emit(driver, { kind: "compaction_finished" });
    await emit(driver, {
      kind: "runtime_diagnostic",
      severity: "warning",
      source: "codex",
      message: "careful",
    });
    const events = await take(iterator as never, 5);
    expect(events.map((event) => event.type)).toEqual([
      "command_accepted",
      "turn_started",
      "compaction_started",
      "compaction_finished",
      "diagnostic",
    ]);
    expect(events.at(-1)).toMatchObject({ severity: "warning", message: "careful" });
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("does not tool-boundary flush after an error in the same turn", async () => {
    const { session, driver } = makeSafeBoundarySession("claude");
    await session.start({ id: "one", kind: "user", text: "start" });
    await emit(driver, { kind: "tool_call", name: "one", input: {} });
    await session.send({ id: "two", kind: "user", text: "follow" });
    await emit(driver, { kind: "error", message: "failed" });
    await emit(driver, { kind: "tool_output", name: "one" });
    expect(driver.writes).toEqual([]);
    await emit(driver, { kind: "turn_end", sessionId: "s1" });
    await vi.waitFor(() => expect(driver.writes).toEqual(["follow"]));
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it.each([
    { input: "codex.server_overloaded", expected: "codex.server_overloaded" },
    { input: "secret/provider/value", expected: "runtime_error" },
  ])("projects adapter error code $input as $expected", async ({ input, expected }) => {
    const { session, driver } = makeSession("codex-cli");
    const iterator = session.events[Symbol.asyncIterator]();
    await session.start({ id: "one", kind: "user", text: "start" });
    await emit(driver, { kind: "error", code: input, message: "provider failed" });
    await emit(driver, { kind: "turn_end", sessionId: "s1" });
    const events = await take(iterator as never, 5);
    expect(events.find((event) => event.type === "turn_completed")).toMatchObject({
      result: {
        outcome: "failed",
        error: { code: expected, message: "provider failed" },
      },
    });
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("opencode keeps one persistent lane and admits busy input as steer", async () => {
    const { session, driver } = makeSession("opencode");
    await session.start({ id: "one", kind: "user", text: "start" });
    expect(await session.send({ id: "two", kind: "user", text: "steer" })).toMatchObject({
      status: "accepted",
      delivery: "steer",
      commandId: "two",
    });
    expect(driver.processes).toHaveLength(1);
    await emit(driver, { kind: "turn_end", sessionId: "s1" });
    await expect(session.send({ id: "three", kind: "user", text: "next" })).resolves.toMatchObject({
      status: "accepted",
      delivery: "prompt",
    });
    expect(driver.processes).toHaveLength(1);
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("Pi accepts a busy send as an in-turn steer", async () => {
    const { session } = makeSession("pi");
    await session.start({ id: "one", kind: "user", text: "start" });
    expect(await session.send({ id: "two", kind: "user", text: "steer" })).toMatchObject({ status: "accepted", delivery: "steer", commandId: "two" });
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });
});

describe("logical-session terminal facts", () => {
  it("reports unsupported extensions without backend-specific core logic", async () => {
    const { session } = makeSession("claude");
    await expect((session as any).invokeExtension("unknown", {})).resolves.toMatchObject({
      ok: false,
      error: { code: "unsupported_extension" },
    });
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("starts an idle persistent-process turn on the existing lane", async () => {
    const { session, driver } = makeSession("claude");
    await session.start({ id: "one", kind: "user", text: "start" });
    await emit(driver, { kind: "turn_end", sessionId: "session-1" });
    await expect(session.send({ id: "two", kind: "user", text: "next" })).resolves.toMatchObject({
      status: "accepted",
      delivery: "prompt",
    });
    expect(driver.writes).toEqual(["next"]);
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("normalizes lane errors into runtime diagnostics", async () => {
    const { session, driver } = makeSession("claude");
    const iterator = session.events[Symbol.asyncIterator]();
    await session.start({ id: "one", kind: "user", text: "start" });
    driver.processes[0].emit("error", new Error("lane exploded"));
    const events = await take(iterator as never, 3);
    expect(events.at(-1)).toMatchObject({
      type: "diagnostic",
      severity: "error",
      message: "lane exploded",
    });
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("fails and releases a session when its unread event buffer overflows", async () => {
    const { session, driver, host } = makeSession("pi");
    await session.start({ id: "one", kind: "user", text: "start" });
    driver.lane!.emitEvents(Array.from({ length: 5 }, () => ({
      kind: "assistant_message_completed" as const,
      text: "x".repeat(1_048_576),
    })));
    await expect(session.closed).resolves.toMatchObject({
      outcome: "crashed",
      error: { code: "event_buffer_overflow" },
      cleanup: { status: "released" },
    });
    expect(host.releases).toHaveLength(1);
  });

  it("bounds overflow teardown when an SDK dispose never settles", async () => {
    vi.useFakeTimers();
    try {
      const { session, driver, host } = makeSession("pi", { timeout: 10 });
      const iterator = session.events[Symbol.asyncIterator]();
      driver.hangDispose = true;
      await session.start({ id: "one", kind: "user", text: "start" });
      driver.lane!.emitEvents(Array.from({ length: 5 }, () => ({
        kind: "assistant_message_completed" as const,
        text: "x".repeat(1_048_576),
      })));
      await expect(session.stop({ reason: "shutdown", forceAfterMs: 10 })).resolves.toMatchObject({
        status: "already_stopping",
        requestId: expect.any(String),
      });
      await vi.advanceTimersByTimeAsync(11);
      await expect(session.closed).resolves.toMatchObject({
        outcome: "crashed",
        error: { code: "event_buffer_overflow" },
        cleanup: { status: "timed_out", error: { code: "lane_stop_timeout" } },
      });
      const observed: Array<AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>> = [];
      for await (const event of { [Symbol.asyncIterator]: () => iterator }) observed.push(event);
      expect(observed.at(-1)).toMatchObject({
        type: "session_closed",
        result: { error: { code: "event_buffer_overflow" } },
      });
      expect(host.releases).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns the interrupted turn id when an SDK abort emits turn_end before resolving", async () => {
    const { session, driver } = makeSession("pi");
    const iterator = session.events[Symbol.asyncIterator]();
    const started = await session.start({ id: "one", kind: "user", text: "start" });
    expect(started).toMatchObject({ status: "accepted" });
    driver.sdkHandle!.isStreaming = true;
    driver.sdkHandle!.abort.mockImplementation(async () => {
      driver.lane!.emitEvents([{
        kind: "turn_end",
        sessionId: "sdk-session",
        turnOwner: driver.currentTerminalOwner,
      }]);
    });

    await expect(session.interrupt({ requestId: "interrupt-one", reason: "test" })).resolves.toEqual({
      status: "accepted",
      requestId: "interrupt-one",
      turnId: started.status === "accepted" ? started.turnId : "unreachable",
    });
    const events = await take(iterator as never, 4);
    expect(events.find((event) => event.type === "turn_completed")).toMatchObject({
      type: "turn_completed",
      result: { outcome: "interrupted" },
    });
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("normalizes an accepted process interrupt followed by SIGINT exit as an interrupted turn", async () => {
    const { session, driver } = makeSession("claude");
    const iterator = session.events[Symbol.asyncIterator]();
    const started = await session.start({ id: "one", kind: "user", text: "start" });
    expect(await session.interrupt({ requestId: "interrupt-process", reason: "test" })).toMatchObject({
      status: "accepted",
      turnId: started.status === "accepted" ? started.turnId : "unreachable",
    });

    driver.processes[0]!.emit("exit", null, "SIGINT");
    await expect(session.closed).resolves.toMatchObject({ outcome: "crashed", signal: "SIGINT" });
    const observed: Array<AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>> = [];
    for await (const event of { [Symbol.asyncIterator]: () => iterator }) observed.push(event);
    expect(observed.find((event) => event.type === "turn_completed")).toMatchObject({
      type: "turn_completed",
      result: { outcome: "interrupted" },
    });
  });

  it("keeps admission closed while a stop-triggered SDK turn_end races a pending abort", async () => {
    const { session, driver } = makeSession("pi");
    await session.start({ id: "one", kind: "user", text: "start" });
    const abortGate = deferred();
    driver.sdkHandle!.isStreaming = true;
    driver.sdkHandle!.abort.mockImplementation(() => {
      driver.lane!.emitEvents([{
        kind: "turn_end",
        sessionId: "sdk-session",
        turnOwner: driver.currentTerminalOwner,
      }]);
      return abortGate.promise;
    });

    const stopping = session.stop({ reason: "owner_request", forceAfterMs: 1_000 });
    expect(session.snapshot().state).toBe("stopping");
    await expect(session.send({ id: "two", kind: "user", text: "must not start" })).resolves.toEqual({
      status: "rejected",
      reason: "closed",
    });
    expect(driver.sdkHandle!.prompt).toHaveBeenCalledOnce();
    abortGate.resolve();
    await expect(stopping).resolves.toMatchObject({ status: "accepted" });
    await expect(session.closed).resolves.toMatchObject({ outcome: "stopped" });
  });

  it.each(["claude", "pi"] as const)("cleans up a late %s open after stop has already closed the session", async (backend) => {
    const gate = deferred();
    const { session, driver } = makeSession(backend, { timeout: 25 });
    if (backend === "pi") driver.sdkOpenGate = gate.promise;
    else driver.spawnGate = gate.promise;

    const starting = session.start({ id: "one", kind: "user", text: "start" });
    await Promise.resolve();
    await expect(session.stop({ reason: "owner_request", forceAfterMs: 10 })).resolves.toMatchObject({ status: "accepted" });
    await expect(session.closed).resolves.toMatchObject({ outcome: "stopped" });
    gate.resolve();
    await expect(starting).resolves.toEqual({ status: "rejected", reason: "closed" });
    if (backend === "pi") expect(driver.sdkHandle!.dispose).toHaveBeenCalledOnce();
    else expect(driver.processes[0].kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("absorbs a rejected process-lane stop while cleaning up a late open", async () => {
    const gate = deferred();
    const stop = vi.spyOn(ProcessLane.prototype, "stop")
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("stop rejected cmk_late_cleanup_fixture"));
    try {
      const { session, driver, host } = makeSession("claude", { timeout: 25 });
      driver.spawnGate = gate.promise;
      const starting = session.start({ id: "one", kind: "user", text: "start" });
      await Promise.resolve();
      await expect(session.stop({ reason: "owner_request", forceAfterMs: 10 })).resolves.toMatchObject({ status: "accepted" });
      gate.resolve();
      await expect(starting).resolves.toEqual({ status: "rejected", reason: "closed" });
      expect(stop).toHaveBeenCalledTimes(2);
      expect(host.rawOutput).toContainEqual(expect.objectContaining({ stream: "stderr", text: expect.stringContaining("stop_failed") }));
      expect(host.rawOutput.map(event => event.text).join("\n")).not.toContain("cmk_late_cleanup_fixture");
      await expect(session.closed).resolves.toMatchObject({ outcome: "stopped" });
    } finally {
      stop.mockRestore();
    }
  });

  it("keeps a late spawn rejection closed after a racing stop", async () => {
    const gate = deferred();
    const { session, driver } = makeSession("claude");
    driver.spawnGate = gate.promise;
    driver.failSpawn = new Error("late spawn failure");
    const starting = session.start({ id: "one", kind: "user", text: "start" });
    await Promise.resolve();
    await session.stop({ reason: "owner_request", forceAfterMs: 10 });
    gate.resolve();
    await expect(starting).resolves.toEqual({ status: "rejected", reason: "closed" });
  });

  it("does not revive an SDK session after the first prompt fails synchronously", async () => {
    const { session, driver } = makeSession("pi");
    driver.failPrompt = new Error("prompt failed");
    const iterator = session.events[Symbol.asyncIterator]();
    expect(await session.start({ id: "one", kind: "user", text: "start" })).toMatchObject({ status: "accepted" });
    const observed = await take(iterator as never, 5);
    expect(observed.find((event) => event.type === "turn_completed")).toMatchObject({
      result: { outcome: "failed" },
    });
    expect(session.snapshot().state).toBe("idle");
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("bounds a hung SDK dispose and still settles closed", async () => {
    vi.useFakeTimers();
    try {
      const { session, driver, host } = makeSession("pi");
      driver.hangDispose = true;
      await session.start({ id: "one", kind: "user", text: "start" });
      const stopped = session.stop({ reason: "owner_request", forceAfterMs: 25 });
      await vi.advanceTimersByTimeAsync(130);
      expect(await stopped).toMatchObject({ status: "accepted" });
      expect(await session.closed).toMatchObject({ outcome: "forced", cleanup: { status: "timed_out", error: { code: "lane_stop_timeout" } } });
      expect(host.releases).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not close or release after the outer stop deadline until hard teardown settles", async () => {
    vi.useFakeTimers();
    try {
      const lane = new ControlledRuntimeLane();
      const gate = deferred();
      lane.stop.mockImplementation(() => gate.promise);
      const { session, host } = makeSession("claude", { lane, timeout: 50 });
      await session.start({ id: "one", kind: "user", text: "start" });
      let closed = false;
      void session.closed.then(() => { closed = true; });

      const stopped = session.stop({ reason: "owner_request", forceAfterMs: 10 });
      await vi.advanceTimersByTimeAsync(11);
      expect(closed).toBe(false);
      expect(host.releases).toHaveLength(0);

      gate.resolve();
      await expect(stopped).resolves.toMatchObject({ status: "accepted" });
      await expect(session.closed).resolves.toMatchObject({ outcome: "forced" });
      expect(host.releases).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("surfaces a hard teardown rejection that arrives after the outer stop deadline", async () => {
    vi.useFakeTimers();
    try {
      const lane = new ControlledRuntimeLane();
      let rejectStop!: (error: Error) => void;
      const laneStop = new Promise<void>((_resolve, reject) => { rejectStop = reject; });
      lane.stop.mockImplementation(() => laneStop);
      const { session, host } = makeSession("claude", { lane, timeout: 50 });
      await session.start({ id: "one", kind: "user", text: "start" });
      let closed = false;
      void session.closed.then(() => { closed = true; });

      const stopped = session.stop({ reason: "owner_request", forceAfterMs: 10 });
      await vi.advanceTimersByTimeAsync(11);
      expect(closed).toBe(false);
      expect(host.releases).toHaveLength(0);

      rejectStop(new Error("tree kill denied"));
      await expect(stopped).resolves.toMatchObject({ status: "failed", error: { code: "stop_failed" } });
      await expect(session.closed).resolves.toMatchObject({
        outcome: "forced",
        error: { code: "stop_failed" },
      });
      expect(host.releases).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("settles closed and releases resources when lane stop rejects", async () => {
    const { session, driver, host } = makeSession("pi");
    await session.start({ id: "one", kind: "user", text: "start" });
    driver.failDispose = new Error("dispose failed");
    await expect(session.stop({ reason: "owner_request", forceAfterMs: 25 })).resolves.toMatchObject({
      status: "failed",
      error: { code: "stop_failed" },
    });
    await expect(session.closed).resolves.toMatchObject({
      outcome: "forced",
      error: { code: "stop_failed" },
      cleanup: { status: "failed", error: { code: "stop_failed" } },
    });
    expect(session.snapshot().state).toBe("closed");
    expect(host.releases).toHaveLength(1);
    await expect(session.stop({ reason: "shutdown", forceAfterMs: 25 })).resolves.toMatchObject({ status: "closed" });
  });

  it("releases host resources as consumer_closed when the event consumer cancels", async () => {
    const { session, host } = makeSession("claude");
    const iterator = session.events[Symbol.asyncIterator]();
    await session.start({ id: "one", kind: "user", text: "start" });
    await iterator.return?.();
    await session.closed;
    expect(host.releases).toHaveLength(1);
    expect(host.releases[0].reason).toBe("consumer_closed");
  });

  it("passes an exact resume id to the physical adapter", async () => {
    const { session, driver } = makeSession("codex-cli", { resumeSessionId: "resume-exact" });
    await session.start({ id: "one", kind: "user", text: "start" });
    expect(driver.spawnContexts[0].config.sessionId).toBe("resume-exact");
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });

  it("classifies failed start and releases the host resource once", async () => {
    const { session, driver, host } = makeSession("claude");
    driver.failSpawn = new Error("spawn failed");
    expect(await session.start({ id: "one", kind: "user", text: "start" })).toMatchObject({ status: "rejected", reason: "runtime_unavailable" });
    expect(await session.closed).toMatchObject({ outcome: "failed_to_start", cleanup: { status: "released" } });
    expect(host.releases).toHaveLength(1);
  });

  it("settles closed and releases resources when lane stop throws", async () => {
    const lane = new ControlledRuntimeLane();
    lane.stop.mockImplementation(() => { throw new Error("stop threw"); });
    const { session, host } = makeSession("claude", { lane });
    await session.start({ id: "one", kind: "user", text: "start" });
    await expect(session.stop({ reason: "owner_request", forceAfterMs: 25 })).resolves.toMatchObject({
      status: "failed",
      error: { code: "stop_failed" },
    });
    await expect(session.closed).resolves.toMatchObject({ outcome: "forced", error: { code: "stop_failed" }, cleanup: { status: "failed", error: { code: "stop_failed" } } });
    expect(host.releases).toHaveLength(1);
  });

  it("classifies an unexpected physical exit as a crash", async () => {
    const { session, driver } = makeSession("claude");
    await session.start({ id: "one", kind: "user", text: "start" });
    driver.processes[0].emit("exit", 7, null);
    expect(await session.closed).toMatchObject({ outcome: "crashed", exitCode: 7, signal: null });
  });

  it("holds a terminal-root lane through group cleanup when owner stop races its exit", async () => {
    const lane = new ControlledRuntimeLane();
    const cleanupGate = deferred();
    lane.stop.mockImplementation(() => cleanupGate.promise);
    const { session, host } = makeSession("claude", { lane, timeout: 1_000 });
    await session.start({ id: "one", kind: "user", text: "start" });

    lane.events.emit("exit", { code: 0, signal: null, reason: "runtime_exit" });
    await Promise.resolve();

    expect(lane.stop).toHaveBeenCalledWith({ reason: "runtime_exit", forceAfterMs: 0 });
    await expect(session.stop({ reason: "owner_request", forceAfterMs: 10 })).resolves.toMatchObject({
      status: "already_stopping",
    });
    expect(session.snapshot()).toMatchObject({ state: "stopping", queuedCommands: [] });
    expect(host.releases).toHaveLength(0);

    cleanupGate.resolve();
    await expect(session.closed).resolves.toMatchObject({ outcome: "crashed", exitCode: 0, signal: null });
    expect(lane.stop).toHaveBeenCalledOnce();
    expect(host.releases).toHaveLength(1);
  });

  it("closes admission immediately while crash cleanup is pending", async () => {
    const releaseGate = deferred();
    const prepared: PreparedExecutionResource = {
      environmentLayers: { base: {}, hostStatic: {}, identityProtected: {}, platformProtected: {}, runtimeProtected: {}, networkProtected: {}, credentialSensitive: {} },
      release: vi.fn(() => releaseGate.promise),
    };
    const { session, driver } = makeSession("claude", { prepared, timeout: 1_000 });
    await session.start({ id: "one", kind: "user", text: "start" });
    driver.processes[0].emit("exit", 7, null);
    await expect(session.send({ id: "two", kind: "user", text: "must not queue" })).resolves.toEqual({
      status: "rejected",
      reason: "closed",
    });
    expect(session.snapshot()).toMatchObject({ state: "stopping", queuedCommands: [] });
    releaseGate.resolve();
    await expect(session.closed).resolves.toMatchObject({ outcome: "crashed" });
  });

  it("bounds a hung host release and still closes the iterator", async () => {
    vi.useFakeTimers();
    try {
      const prepared: PreparedExecutionResource = {
        environmentLayers: { base: {}, hostStatic: {}, identityProtected: {}, platformProtected: {}, runtimeProtected: {}, networkProtected: {}, credentialSensitive: {} },
        release: () => new Promise(() => {}),
      };
      const { session } = makeSession("claude", { prepared, timeout: 25 });
      await session.start({ id: "one", kind: "user", text: "start" });
      const stopped = session.stop({ reason: "owner_request", forceAfterMs: 10 });
      await vi.advanceTimersByTimeAsync(30);
      await stopped;
      expect(await session.closed).toMatchObject({ outcome: "stopped", cleanup: { status: "timed_out" } });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["throw", "reject"] as const)("settles one failed cleanup diagnostic when host release %ss", async (mode) => {
    const prepared: PreparedExecutionResource = {
      environmentLayers: { base: {}, hostStatic: {}, identityProtected: {}, platformProtected: {}, runtimeProtected: {}, networkProtected: {}, credentialSensitive: {} },
      release: vi.fn(() => {
        if (mode === "throw") throw new Error("private release detail");
        return Promise.reject(new Error("private release detail"));
      }),
    };
    const { session } = makeSession("claude", { prepared });
    const iterator = session.events[Symbol.asyncIterator]();
    await session.start({ id: "one", kind: "user", text: "start" });
    await expect(session.stop({ reason: "owner_request", forceAfterMs: 10 })).resolves.toMatchObject({ status: "accepted" });
    await expect(session.closed).resolves.toMatchObject({
      outcome: "stopped",
      cleanup: { status: "failed", error: { code: "host_release_failed" } },
    });
    const observed: Array<AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>> = [];
    for await (const event of { [Symbol.asyncIterator]: () => iterator }) observed.push(event);
    expect(observed.filter((event) => event.type === "diagnostic" && event.source === "host")).toHaveLength(1);
    expect(observed.at(-1)?.type).toBe("session_closed");
    expect(prepared.release).toHaveBeenCalledOnce();
  });

  it("shares one terminal cleanup across concurrent stop calls", async () => {
    let release!: () => void;
    const releaseGate = new Promise<void>((resolve) => { release = resolve; });
    const prepared: PreparedExecutionResource = {
      environmentLayers: { base: {}, hostStatic: {}, identityProtected: {}, platformProtected: {}, runtimeProtected: {}, networkProtected: {}, credentialSensitive: {} },
      release: vi.fn(() => releaseGate),
    };
    const { session } = makeSession("claude", { prepared, timeout: 1_000 });
    await session.start({ id: "one", kind: "user", text: "start" });
    const first = session.stop({ reason: "owner_request", forceAfterMs: 10 });
    expect(await session.stop({ reason: "shutdown", forceAfterMs: 10 })).toMatchObject({ status: "already_stopping" });
    release();
    expect(await first).toMatchObject({ status: "accepted" });
    await session.closed;
    expect(prepared.release).toHaveBeenCalledOnce();
  });
});

it.each(["negative", "reject"] as const)("cleans a late %s physical admission after stop without accepting work", async outcome => {
  const lane = new ControlledRuntimeLane();
  let resolve!: (value: LaneAdmission) => void, reject!: (error: unknown) => void;
  lane.startPromise = new Promise<LaneAdmission>((yes, no) => { resolve = yes; reject = no; });
  const entered = vi.fn(); lane.onStart = entered;
  const { session, host } = makeSession("claude", { lane });
  const observed: Array<AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>> = [];
  const collect = (async () => { for await (const event of session.events) observed.push(event); })();
  const starting = session.start({ id: "old", kind: "user", text: "held" });
  await vi.waitFor(() => expect(entered).toHaveBeenCalledOnce());
  await session.stop({ reason: "owner_request", forceAfterMs: 10 });
  await session.closed;
  if (outcome === "negative") resolve({ ok: false, reason: "late unavailable" }); else reject(new Error("late admission rejected"));
  await expect(starting).resolves.toEqual({ status: "rejected", reason: "closed" });
  await collect;
  expect(lane.stop).toHaveBeenCalledTimes(2);
  expect(host.releases).toHaveLength(1);
  expect(observed.some(event => event.type === "command_accepted")).toBe(false);
  expect(await session.send({ id: "new", kind: "user", text: "later" })).toMatchObject({ status: "rejected", reason: "closed" });
});


describe("session activity independent of root execution", () => {
  it("keeps a working snapshot without creating a root and accepts the next input normally", async () => {
    const lane = new ControlledRuntimeLane();
    lane.startAdmission = { ok: true, acceptedAs: "prompt", receipt: "agy:test:1" };
    lane.sendAdmission = { ok: true, acceptedAs: "prompt", receipt: "agy:test:2" };
    const { session } = makeSession("agy", { lane });
    const events: AgentEvent<BuiltinBackendSpecs, "agy">[] = [];
    const collect = (async () => { for await (const event of session.events) events.push(event); })();
    try {
      await session.start({ id: "first", kind: "user", text: "first" });
      lane.emit({ kind: "session_activity", observation: { status: "running", source: "native" } });
      lane.emit({ kind: "turn_end", turnOwner: "agy:test:1", outcome: "success" });
      expect(session.snapshot()).toMatchObject({ state: "working", activeTurn: undefined, activity: { status: "running" } });
      await session.send({ id: "second", kind: "user", text: "second" });
      const active = session.snapshot().activeTurn;
      lane.emit({ kind: "tool_output", callId: "old", name: "background", output: "OLD_RESULT", attribution: { scope: "session" } });
      lane.emit({ kind: "assistant_message_delta", text: "SESSION_REPLY", attribution: { scope: "session" } });
      expect(session.snapshot().activeTurn).toEqual(active);
      lane.emit({ kind: "session_activity", observation: { status: "unknown", source: "native" } });
      lane.emit({ kind: "turn_end", turnOwner: "agy:test:2", outcome: "success" });
      expect(session.snapshot()).toMatchObject({ state: "idle", activeTurn: undefined, activity: { status: "unknown" } });
      lane.emit({ kind: "session_activity", observation: { status: "idle", source: "native" } });
      expect(session.snapshot().state).toBe("idle");
    } finally { await session.stop({ reason: "shutdown", forceAfterMs: 0 }); await collect; }
    expect(events.filter(event => event.type === "turn_started")).toHaveLength(2);
    expect(events.filter(event => event.type === "turn_completed")).toHaveLength(2);
    expect(events.filter(event => event.type === "tool_finished")).toHaveLength(0);
    expect(events.filter(event => event.type === "activity")).toMatchObject([{ kind: "tool_output", output: "OLD_RESULT" }, { kind: "assistant_message_completed", text: "SESSION_REPLY" }]);
    const count = events.length;
    lane.emit({ kind: "session_activity", observation: { status: "running", source: "stale" } });
    expect(events).toHaveLength(count);
    expect(session.snapshot().state).toBe("closed");
  });
});

describe("session content delivery without an idle observation", () => {
  it("publishes late text within a bounded window while unknown and without opening another turn", async () => {
    vi.useFakeTimers();
    const lane = new ControlledRuntimeLane();
    const { session } = makeSession("claude", { lane });
    const events: AgentEvent<BuiltinBackendSpecs, "claude">[] = [];
    const collect = (async () => { for await (const event of session.events) events.push(event); })();
    try {
      await session.start({ id: "first", kind: "user", text: "first" });
      lane.emit({ kind: "session_activity", observation: { status: "unknown", source: "native" } });
      lane.emit({ kind: "turn_end", turnOwner: "claude:test:1", outcome: "success" });
      lane.emit({ kind: "assistant_message_delta", text: "LATE_REPLY", attribution: { scope: "session" } });
      await vi.advanceTimersByTimeAsync(250);
      lane.emit({ kind: "assistant_message_delta", text: "\nSECOND_LINE", attribution: { scope: "session" } });
      await vi.advanceTimersByTimeAsync(249);
      expect(events.filter(event => event.type === "activity")).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(events.filter(event => event.type === "activity")).toMatchObject([{ kind: "assistant_message_completed", text: "LATE_REPLY\nSECOND_LINE" }]);
      expect(events.filter(event => event.type === "turn_started")).toHaveLength(1);
      expect(events.filter(event => event.type === "turn_completed")).toHaveLength(1);
      expect(events.filter(event => event.type === "session_activity")).toHaveLength(1);
      expect(session.snapshot()).toMatchObject({ state: "idle", activeTurn: undefined, activity: { status: "unknown" } });
    } finally { await session.stop({ reason: "shutdown", forceAfterMs: 0 }); await collect; vi.useRealTimers(); }
    expect(events.filter(event => event.type === "activity")).toHaveLength(1);
  });
});


it("flushes a pending session fragment once when close arrives before its delivery window", async () => {
  vi.useFakeTimers();
  const lane = new ControlledRuntimeLane();
  const { session } = makeSession("claude", { lane });
  const events: AgentEvent<BuiltinBackendSpecs, "claude">[] = [];
  const collect = (async () => { for await (const event of session.events) events.push(event); })();
  try {
    await session.start({ id: "one", kind: "user", text: "one" });
    lane.emit({ kind: "turn_end", turnOwner: "claude:test:1", outcome: "success" });
    lane.emit({ kind: "assistant_message_delta", text: "LAST_FRAGMENT", attribution: { scope: "session" } });
    await vi.advanceTimersByTimeAsync(499);
    await session.stop({ reason: "shutdown", forceAfterMs: 0 });
    await collect;
    await vi.advanceTimersByTimeAsync(1);
    expect(events.filter(event => event.type === "activity")).toMatchObject([{ text: "LAST_FRAGMENT" }]);
    expect(events.filter(event => event.type === "session_closed")).toHaveLength(1);
  } finally { await session.stop({ reason: "shutdown", forceAfterMs: 0 }); vi.useRealTimers(); }
});

describe("dequeue-time host.prepareDeliveryBatch", () => {
  it("defers prepareDeliveryBatch until next_turn_queue dequeue, collapses unread wakes, and merges external IM + webhook into one prompt", async () => {
    const lane = new ControlledRuntimeLane();
    lane.startAdmission = { ok: true, acceptedAs: "prompt", receipt: "codex-cli:test:1" };
    lane.sendAdmission = { ok: true, acceptedAs: "prompt", receipt: "codex-cli:test:2" };
    const sentTexts: string[] = [];
    lane.onSend = (input) => sentTexts.push(input.text);
    const prepareDeliveryBatch = vi.fn(async (batch: readonly AgentMessage[]) => {
      const out: AgentMessage[] = [];
      let sawWake = false;
      for (const m of batch) {
        if (m.id.startsWith("wake_")) {
          if (sawWake) continue;
          sawWake = true;
          out.push({ ...m, text: "JIT_INLINED(#10,#11)" });
        } else {
          out.push(m);
        }
      }
      return out;
    });

    const { session } = makeSession("codex-cli", {
      lane,
      capabilities: { ...capabilitiesFor("codex-cli"), midTurnDelivery: "next_turn_queue" },
      prepareDeliveryBatch,
    });
    const events: AgentEvent<BuiltinBackendSpecs, "codex-cli">[] = [];
    const collect = (async () => { for await (const event of session.events) events.push(event); })();

    try {
      await session.start({ id: "turn_1", kind: "user", text: "initial work" });
      expect(prepareDeliveryBatch).toHaveBeenCalledTimes(1);

      // Queue 2 unread wakes + external IM + webhook while Turn 1 is still active:
      // prepareDeliveryBatch MUST NOT run while queued!
      expect(await session.send({ id: "wake_1", kind: "user", text: "placeholder 1" })).toMatchObject({ status: "queued" });
      expect(await session.send({ id: "im_1", kind: "user", text: '{"kind":"im","platform":"telegram","text":"hi from tg"}' })).toMatchObject({ status: "queued" });
      expect(await session.send({ id: "wake_2", kind: "user", text: "placeholder 2" })).toMatchObject({ status: "queued" });
      expect(await session.send({ id: "wh_1", kind: "user", text: "[Webhook: GitHub] PR opened" })).toMatchObject({ status: "queued" });
      expect(prepareDeliveryBatch).toHaveBeenCalledTimes(1);

      // Finish Turn 1 -> dequeue triggers ONE prepareDeliveryBatch over the whole mixed batch.
      lane.emit({ kind: "turn_end", turnOwner: "codex-cli:test:1", outcome: "success" });
      await vi.waitFor(() => expect(sentTexts).toHaveLength(1));

      expect(prepareDeliveryBatch).toHaveBeenCalledTimes(2);
      expect(prepareDeliveryBatch.mock.calls[1]![0]!.map((m) => m.id)).toEqual(["wake_1", "im_1", "wake_2", "wh_1"]);
      expect(sentTexts[0]).toBe(
        'JIT_INLINED(#10,#11)\n\n{"kind":"im","platform":"telegram","text":"hi from tg"}\n\n[Webhook: GitHub] PR opened',
      );
      const acceptedIds = events
        .filter((e): e is Extract<AgentEvent<BuiltinBackendSpecs, "codex-cli">, { type: "command_accepted" }> => e.type === "command_accepted")
        .map((e) => e.commandId);
      expect(acceptedIds).toEqual(["turn_1", "wake_1", "im_1", "wh_1"]);
    } finally {
      await session.stop({ reason: "shutdown", forceAfterMs: 0 });
      await collect;
    }
  });

  it("defers prepareDeliveryBatch until safe_boundary_queue drain and merges queued batch on tool_output", async () => {
    const lane = new ControlledRuntimeLane();
    lane.startAdmission = { ok: true, acceptedAs: "prompt", receipt: "codex-cli:test:1" };
    lane.sendAdmission = { ok: true, acceptedAs: "steer", receipt: "codex-cli:test:1" };
    const sentTexts: string[] = [];
    lane.onSend = (input) => sentTexts.push(input.text);
    const prepareDeliveryBatch = vi.fn(async (batch: readonly AgentMessage[]) =>
      batch.map((m) => (m.id === "wake_sb" ? { ...m, text: "JIT_SAFE_BOUNDARY(#20)" } : m)),
    );

    const { session } = makeSafeBoundarySession("codex-cli", { lane, prepareDeliveryBatch });
    try {
      await session.start({ id: "turn_1", kind: "user", text: "initial work" });
      lane.emit({ kind: "tool_call", name: "Bash", input: { cmd: "sleep 1" } });
      expect(await session.send({ id: "wake_sb", kind: "user", text: "placeholder" })).toMatchObject({ status: "queued" });
      expect(await session.send({ id: "im_sb", kind: "user", text: '{"kind":"im","text":"sb im"}' })).toMatchObject({ status: "queued" });
      expect(prepareDeliveryBatch).toHaveBeenCalledTimes(1);

      lane.emit({ kind: "tool_output", name: "Bash", output: "ok" });
      await vi.waitFor(() => expect(sentTexts).toHaveLength(1));

      expect(prepareDeliveryBatch).toHaveBeenCalledTimes(2);
      expect(sentTexts[0]).toBe('JIT_SAFE_BOUNDARY(#20)\n\n{"kind":"im","text":"sb im"}');
    } finally {
      await session.stop({ reason: "shutdown", forceAfterMs: 0 });
    }
  });

  it("drops only empty unread wakes in a mixed batch while still delivering external IM and webhook", async () => {
    const lane = new ControlledRuntimeLane();
    lane.startAdmission = { ok: true, acceptedAs: "prompt", receipt: "codex-cli:test:1" };
    lane.sendAdmission = { ok: true, acceptedAs: "prompt", receipt: "codex-cli:test:2" };
    const sentTexts: string[] = [];
    lane.onSend = (input) => sentTexts.push(input.text);
    const prepareDeliveryBatch = vi.fn(async (batch: readonly AgentMessage[]) =>
      batch.filter((m) => !m.id.startsWith("empty_wake_")),
    );

    const { session } = makeSession("codex-cli", {
      lane,
      capabilities: { ...capabilitiesFor("codex-cli"), midTurnDelivery: "next_turn_queue" },
      prepareDeliveryBatch,
    });
    try {
      await session.start({ id: "turn_1", kind: "user", text: "initial" });
      await session.send({ id: "empty_wake_1", kind: "user", text: "stale unread" });
      await session.send({ id: "im_1", kind: "user", text: '{"kind":"im","text":"must survive"}' });
      await session.send({ id: "wh_1", kind: "user", text: "[Webhook] must survive" });

      lane.emit({ kind: "turn_end", turnOwner: "codex-cli:test:1", outcome: "success" });
      await vi.waitFor(() => expect(sentTexts).toHaveLength(1));
      expect(sentTexts[0]).toBe('{"kind":"im","text":"must survive"}\n\n[Webhook] must survive');
    } finally {
      await session.stop({ reason: "shutdown", forceAfterMs: 0 });
    }
  });

  it("skips starting a turn without touching the lane when prepareDeliveryBatch returns empty", async () => {
    const lane = new ControlledRuntimeLane();
    lane.startAdmission = { ok: true, acceptedAs: "prompt", receipt: "codex-cli:test:1" };
    const sendSpy = vi.spyOn(lane, "send");
    const prepareDeliveryBatch = vi.fn(async (batch: readonly AgentMessage[]) =>
      batch.filter((m) => m.id !== "empty_only"),
    );

    const { session } = makeSession("codex-cli", {
      lane,
      capabilities: { ...capabilitiesFor("codex-cli"), midTurnDelivery: "next_turn_queue" },
      prepareDeliveryBatch,
    });
    const events: AgentEvent<BuiltinBackendSpecs, "codex-cli">[] = [];
    const collect = (async () => { for await (const event of session.events) events.push(event); })();
    try {
      await session.start({ id: "turn_1", kind: "user", text: "initial" });
      lane.emit({ kind: "turn_end", turnOwner: "codex-cli:test:1", outcome: "success" });
      await vi.waitFor(() => expect(session.snapshot().state).toBe("idle"));

      const receipt = await session.send({ id: "empty_only", kind: "user", text: "stale" });
      expect(receipt).toEqual({ status: "skipped", commandId: "empty_only" });
      expect(sendSpy).not.toHaveBeenCalled();
      expect(events.filter((e) => e.type === "turn_started")).toHaveLength(1);
      expect(session.snapshot().state).toBe("idle");
    } finally {
      await session.stop({ reason: "shutdown", forceAfterMs: 0 });
      await collect;
    }
  });

  it("passes delivery context ('prompt' vs 'steer') to prepareDeliveryBatch across startTurn, steer, safe_boundary_queue, and runtime_busy fallback", async () => {
    const lane = new ControlledRuntimeLane();
    lane.startAdmission = { ok: true, acceptedAs: "prompt", receipt: "codex-cli:test:1" };
    lane.sendAdmission = { ok: true, acceptedAs: "steer", receipt: "codex-cli:test:1" };
    const seenContexts: Array<{ ids: string[]; delivery: string | undefined }> = [];
    const prepareDeliveryBatch = vi.fn(async (batch: readonly AgentMessage[], context?: { readonly delivery: "prompt" | "steer" }) => {
      seenContexts.push({ ids: batch.map((m) => m.id), delivery: context?.delivery });
      return batch;
    });

    const { session } = makeSession("codex-cli", {
      lane,
      capabilities: { ...capabilitiesFor("codex-cli"), midTurnDelivery: "steer" },
      prepareDeliveryBatch,
    });
    try {
      await session.start({ id: "turn_1", kind: "user", text: "initial" });
      await session.send({ id: "steer_1", kind: "user", text: "mid-turn steer" });

      // If a steer hits runtime_busy and is queued for the next turn, next turn calls prepareDeliveryBatch with delivery="prompt".
      lane.sendAdmission = { ok: false, reason: "runtime_busy", error: "busy" };
      expect(await session.send({ id: "steer_deferred", kind: "user", text: "deferred to next turn" })).toMatchObject({ status: "queued" });

      lane.sendAdmission = { ok: true, acceptedAs: "prompt", receipt: "codex-cli:test:2" };
      lane.emit({ kind: "turn_end", turnOwner: "codex-cli:test:1", outcome: "success" });
      await vi.waitFor(() => expect(seenContexts).toHaveLength(4));

      expect(seenContexts).toEqual([
        { ids: ["turn_1"], delivery: "prompt" },
        { ids: ["steer_1"], delivery: "steer" },
        { ids: ["steer_deferred"], delivery: "steer" },
        { ids: ["steer_deferred"], delivery: "prompt" },
      ]);
    } finally {
      await session.stop({ reason: "shutdown", forceAfterMs: 0 });
    }
  });
});

describe("LogicalAgentSession generic transient cold-start retry", () => {
  it("retries transient_start_failure and pre-session_init transport errors with a fresh lane while preserving resumeSessionId", async () => {
    const openedLanes: ControlledRuntimeLane[] = [];
    const seenSessionIds: Array<string | undefined> = [];
    const { session } = makeSession("cursor", {
      resumeSessionId: "saved-session-1",
      transientStartRetryDelaysMs: [0, 0],
      laneFactory: (ctx) => {
        seenSessionIds.push(ctx.config.sessionId);
        const lane = new ControlledRuntimeLane();
        const attempt = openedLanes.length;
        openedLanes.push(lane);
        if (attempt === 0) {
          lane.startAdmission = { ok: false, reason: "transient_start_failure", error: "model catalog temporarily unavailable" };
        } else if (attempt === 1) {
          lane.startImpl = async () => {
            throw new Error("Post https://api.example.com/v1: unexpected EOF");
          };
        } else {
          lane.startImpl = async () => {
            lane.emit({ kind: "session_init", sessionId: "saved-session-1", acquisition: { status: "resumed", evidence: "native_api" } });
            return { ok: true, acceptedAs: "prompt", receipt: "cursor:test:1" };
          };
        }
        return lane;
      },
    });
    const events: AgentEvent<BuiltinBackendSpecs, "cursor">[] = [];
    const collecting = (async () => { for await (const event of session.events) events.push(event); })();
    try {
      const receipt = await session.start({ id: "m1", kind: "user", text: "hello" });
      expect(receipt).toMatchObject({ status: "accepted", commandId: "m1" });
      expect(openedLanes).toHaveLength(3);
      expect(seenSessionIds).toEqual(["saved-session-1", "saved-session-1", "saved-session-1"]);
      expect(openedLanes[0]!.stop).toHaveBeenCalledTimes(1);
      expect(openedLanes[1]!.stop).toHaveBeenCalledTimes(1);
      expect(openedLanes[2]!.stop).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(events.filter((event) => event.type === "session_started")).toEqual([
        expect.objectContaining({ type: "session_started", backendSessionId: "saved-session-1" }),
      ]));
    } finally {
      await session.stop({ reason: "shutdown", forceAfterMs: 0 });
      await collecting;
    }
  });

  it("does not retry after session_init has been emitted or on non-transient/OS errors", async () => {
    const postInitLanes: ControlledRuntimeLane[] = [];
    const { session: postInitSession } = makeSession("cursor", {
      transientStartRetryDelaysMs: [0, 0],
      laneFactory: () => {
        const lane = new ControlledRuntimeLane();
        postInitLanes.push(lane);
        lane.startImpl = async () => {
          lane.emit({ kind: "session_init", sessionId: "already-open" });
          throw new Error("socket hang up");
        };
        return lane;
      },
    });
    const postInitReceipt = await postInitSession.start({ id: "m1", kind: "user", text: "hello" });
    expect(postInitReceipt).toMatchObject({ status: "rejected", reason: "runtime_unavailable", error: { code: "failed_to_start" } });
    expect(postInitLanes).toHaveLength(1);

    for (const reason of ["incompatible_configuration", "authentication", "reset_required"] as const) {
      const lanes: ControlledRuntimeLane[] = [];
      const { session } = makeSession("cursor", {
        transientStartRetryDelaysMs: [0, 0],
        laneFactory: () => {
          const lane = new ControlledRuntimeLane();
          lanes.push(lane);
          lane.startAdmission = { ok: false, reason, error: `structured ${reason}` };
          return lane;
        },
      });
      const receipt = await session.start({ id: `m-${reason}`, kind: "user", text: "hello" });
      expect(receipt).toMatchObject({ status: "rejected", reason: "runtime_unavailable" });
      expect(lanes).toHaveLength(1);
    }

    const enoentLanes: ControlledRuntimeLane[] = [];
    const { session: enoentSession } = makeSession("cursor", {
      transientStartRetryDelaysMs: [0, 0],
      laneFactory: () => {
        const lane = new ControlledRuntimeLane();
        enoentLanes.push(lane);
        lane.startImpl = async () => {
          throw Object.assign(new Error("spawn cursor-agent ENOENT"), { code: "ENOENT" });
        };
        return lane;
      },
    });
    const enoentReceipt = await enoentSession.start({ id: "m-enoent", kind: "user", text: "hello" });
    expect(enoentReceipt).toMatchObject({ status: "rejected", reason: "runtime_unavailable", error: { code: "failed_to_start" } });
    expect(enoentLanes).toHaveLength(1);
  });

  it("surfaces retryable failed_to_start on retry exhaustion and cancels backoff immediately on stop()", async () => {
    const exhaustedLanes: ControlledRuntimeLane[] = [];
    const { session: exhausted } = makeSession("cursor", {
      transientStartRetryDelaysMs: [0, 0],
      laneFactory: () => {
        const lane = new ControlledRuntimeLane();
        exhaustedLanes.push(lane);
        lane.startAdmission = { ok: false, reason: "transient_start_failure", error: "catalog temporarily unavailable" };
        return lane;
      },
    });
    const exhaustedReceipt = await exhausted.start({ id: "m1", kind: "user", text: "hello" });
    expect(exhaustedReceipt).toMatchObject({
      status: "rejected",
      reason: "runtime_unavailable",
      error: {
        category: "process",
        code: "failed_to_start",
        retryable: true,
        message: "catalog temporarily unavailable",
      },
    });
    expect(exhaustedLanes).toHaveLength(3);
    for (const lane of exhaustedLanes) expect(lane.stop).toHaveBeenCalledTimes(1);

    let firstStopped!: () => void;
    const firstStoppedPromise = new Promise<void>((resolve) => { firstStopped = resolve; });
    const cancelledLanes: ControlledRuntimeLane[] = [];
    const { session: cancelled } = makeSession("cursor", {
      transientStartRetryDelaysMs: [10_000, 10_000],
      laneFactory: () => {
        const lane = new ControlledRuntimeLane();
        cancelledLanes.push(lane);
        lane.stop.mockImplementationOnce(async () => { firstStopped(); });
        lane.startAdmission = { ok: false, reason: "transient_start_failure", error: "catalog temporarily unavailable" };
        return lane;
      },
    });
    const startedAt = Date.now();
    const starting = cancelled.start({ id: "m-cancel", kind: "user", text: "hello" });
    await firstStoppedPromise;
    await cancelled.stop({ reason: "owner_request", forceAfterMs: 0 });
    expect(await starting).toEqual({ status: "rejected", reason: "closed" });
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(cancelledLanes).toHaveLength(1);
  });
});
