import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdapterLaunchContext, RuntimeLane } from "../../internal/adapter.js";
import { createAgentDriverSdk } from "../../sdk.js";
import {
  collectLaneEvents as eventsFrom,
  createFakeAcpProcess,
  failJsonRpc,
  respondJsonRpc as respond,
  sendJsonRpc,
  type FakeAcpProcess as FakeProcess,
  type RpcMessage,
} from "../../testing/acp-harness.js";
import { fakeLaunchContext } from "../../testing/adapter-fixture.js";
import { createFakeAgentDriverHost } from "../../testing/fake-host.js";
import { CursorAcpLane } from "./acp-lane.js";
import { CursorDriver } from "./index.js";

let lastSpawn: { command: string; args: string[]; opts: unknown } | null = null;
let spawned: FakeProcess[] = [];
let onClientMessage: (process: FakeProcess, message: RpcMessage) => void = () => {};
let killEmitsExit = false;
const killProcessTree = vi.hoisted(() => vi.fn());

function fakeProcess(): FakeProcess {
  let proc!: FakeProcess;
  proc = createFakeAcpProcess({
    onMessage: (p, message) => onClientMessage(p, message),
    kill: vi.fn((signal: NodeJS.Signals = "SIGTERM") => {
      if (killEmitsExit) {
        proc.finish(null, signal);
      }
      return true;
    }),
  });
  return proc;
}

vi.mock("../../internal/kill-tree.js", async () => {
  const actual = await vi.importActual<typeof import("../../internal/kill-tree.js")>("../../internal/kill-tree.js");
  return {
    ...actual,
    killProcessTree,
    spawnAgentProcess: (command: string, args: string[], opts: unknown) => {
      lastSpawn = { command, args, opts };
      const process = fakeProcess();
      spawned.push(process);
      return process as never;
    },
  };
});

const temporaryDirectories: string[] = [];

function baseCtx(overrides: Partial<AdapterLaunchContext> = {}): AdapterLaunchContext {
  const workingDirectory = mkdtempSync(join(tmpdir(), "cursor-acp-test-"));
  temporaryDirectories.push(workingDirectory);
  return fakeLaunchContext("cursor", workingDirectory, {
    standingPrompt: "You are Cursor.",
    prompt: "say hi",
    config: { runtimeConfig: { model: { kind: "default" } } },
    ...overrides,
  });
}

function fail(process: FakeProcess, request: RpcMessage, message: string, data?: unknown): void {
  failJsonRpc(process, request, message, { data });
}

interface FakeServer {
  readonly messages: RpcMessage[];
  readonly prompts: RpcMessage[];
}

async function openCursorLane(overrides: Partial<AdapterLaunchContext> = {}) {
  const lane = await new CursorDriver().openLane(baseCtx(overrides));
  const events = eventsFrom(lane);
  return { lane, events };
}

function namedModelCtx(name: string, sessionId?: string): Partial<AdapterLaunchContext> {
  return {
    config: {
      ...(sessionId ? { sessionId } : {}),
      runtimeConfig: { model: { kind: "named", name } },
    },
  };
}

async function startPendingHandshake() {
  const messages: RpcMessage[] = [];
  onClientMessage = (_process, message) => { messages.push(message); };
  const lane = await new CursorDriver().openLane(baseCtx());
  const obs = attachLaneObservers(lane);
  const starting = lane.start({ text: "must not admit" });
  await vi.waitFor(() => expect(messages.map((message) => message.method)).toEqual(["initialize"]));
  return { lane, starting, process: spawned[0]!, ...obs };
}

function attachLaneObservers(lane: RuntimeLane) {
  const events = eventsFrom(lane);
  const errors: Error[] = [];
  const exits: unknown[] = [];
  lane.on("error", (error) => errors.push(error instanceof Error ? error : new Error(String(error))));
  lane.on("exit", (exit) => exits.push(exit));
  return { events, errors, exits };
}

function emitSessionUpdate(process: FakeProcess, update: RpcMessage, sessionId = "cursor-acp-session"): void {
  sendJsonRpc(process, { method: "session/update", params: { sessionId, update } });
}

function emitPermissionRequest(
  process: FakeProcess,
  id: string,
  options: RpcMessage[],
  sessionId = "cursor-acp-session",
): void {
  sendJsonRpc(process, { id, method: "session/request_permission", params: { sessionId, options } });
}

async function openPublicCursorSession(
  launchId: string,
  model: { kind: "default" } | { kind: "named"; name: string } = { kind: "default" },
) {
  const host = createFakeAgentDriverHost();
  const workingDirectory = mkdtempSync(join(tmpdir(), "cursor-acp-public-test-"));
  temporaryDirectories.push(workingDirectory);
  const opened = await createAgentDriverSdk({ host }).open({
    backend: "cursor",
    config: { model },
    launch: { workingDirectory, instructions: { format: "markdown", content: "" }, launchId },
  });
  if (!opened.ok) throw new Error(opened.error.message);
  return { session: opened.session, host };
}

function installServer(options: {
  sessionId?: string;
  loadError?: string;
  omitLoadSessionId?: boolean;
  omitNewSessionId?: boolean;
  modelOptions?: unknown[];
  onNewSession?: (process: FakeProcess, message: RpcMessage) => boolean | void;
  onMessage?: (process: FakeProcess, message: RpcMessage, server: FakeServer) => boolean | void;
} = {}): FakeServer {
  const messages: RpcMessage[] = [];
  const prompts: RpcMessage[] = [];
  const server: FakeServer = { messages, prompts };
  const sessionId = options.sessionId ?? "cursor-acp-session";
  onClientMessage = (process, message) => {
    messages.push(message);
    if (options.onMessage?.(process, message, server) === true) return;
    switch (message.method) {
      case "initialize":
        respond(process, message, {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true },
          authMethods: [{ id: "cursor_login", name: "Cursor Login" }],
        });
        break;
      case "authenticate":
        respond(process, message, {});
        break;
      case "session/new":
        if (options.onNewSession?.(process, message) === true) break;
        respond(process, message, {
          ...(options.omitNewSessionId ? {} : { sessionId }),
          configOptions: options.modelOptions ? [{ id: "model", options: options.modelOptions }] : [],
        });
        break;
      case "session/load":
        if (options.loadError) fail(process, message, "Invalid params", { message: options.loadError });
        else respond(process, message, {
          ...(options.omitLoadSessionId ? {} : { sessionId }),
          configOptions: options.modelOptions ? [{ id: "model", options: options.modelOptions }] : [],
        });
        break;
      case "session/set_config_option":
        respond(process, message, {
          configOptions: [{
            id: "model",
            currentValue: (message.params as { value?: unknown } | undefined)?.value,
          }],
        });
        break;
      case "session/prompt":
        prompts.push(message);
        break;
    }
  };
  return server;
}

function completePrompt(process: FakeProcess, prompt: RpcMessage, stopReason = "end_turn"): void {
  respond(process, prompt, { stopReason });
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  lastSpawn = null;
  spawned = [];
  onClientMessage = () => {};
  killEmitsExit = false;
  killProcessTree.mockReset();
  killProcessTree.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("CursorDriver persistent ACP transport", () => {
  it("skips native catalog creation during installation checks", async () => {
    const catalogProbe = vi.fn();
    expect(await new CursorDriver(catalogProbe).probe(process.execPath, false)).toMatchObject({ status: "healthy" });
    expect(catalogProbe).not.toHaveBeenCalled();
    expect(spawned).toEqual([]);
  });

  it("uses the ACP session/new probe for a non-fatal startup catalog", async () => {
    const catalogProbe = vi.fn(async () => ({
      updateMode: "unsupported" as const,
      models: [{
        id: "grok-4.6[effort=high,fast=true]",
        displayName: "grok-4.6",
        supportedReasoningEfforts: [] as const,
      }],
    }));
    const result = await new CursorDriver(catalogProbe).probe(process.execPath);

    expect(catalogProbe).toHaveBeenCalledWith(process.execPath);
    expect(result).toEqual(expect.objectContaining({
      status: "healthy",
      reasoning: {
        updateMode: "unsupported",
        models: [{
          id: "grok-4.6[effort=high,fast=true]",
          displayName: "grok-4.6",
          supportedReasoningEfforts: [],
        }],
      },
    }));
  });

  it("keeps runtime health healthy when ACP catalog discovery fails and attaches modelDiscoveryError", async () => {
    await expect(new CursorDriver(async () => { throw new Error("ETIMEDOUT"); }).probe(process.execPath))
      .resolves.toMatchObject({
        status: "healthy",
        reasoning: undefined,
        modelDiscoveryError: {
          reason: "timeout",
          code: "cursor_model_probe_timeout",
        },
      });
    await expect(new CursorDriver(async () => undefined).probe(process.execPath))
      .resolves.toMatchObject({
        status: "healthy",
        reasoning: undefined,
        modelDiscoveryError: {
          reason: "parse_empty",
          code: "cursor_model_catalog_empty",
        },
      });
  });

  it("spawns cursor-agent acp once with piped stdin and performs the strict handshake before prompt", async () => {
    const server = installServer();
    const driver = new CursorDriver();
    const lane = await driver.openLane(baseCtx());
    const events = eventsFrom(lane);

    await expect(lane.start({ text: "say hi" })).resolves.toEqual({
      ok: true,
      acceptedAs: "prompt",
      receipt: "cursor:acp:4",
    });
    expect(lane.currentSessionId).toBe("cursor-acp-session");
    await expect(lane.start({ text: "again" })).resolves.toEqual({
      ok: false,
      reason: "runtime_error",
      error: "Cursor ACP session already started",
    });
    await expect(lane.send({ text: "busy", mode: "busy" })).resolves.toEqual({
      ok: true,
      acceptedAs: "steer",
      receipt: "cursor:acp:5",
    });
    await expect(lane.send({ text: "idle", mode: "idle" })).resolves.toEqual({
      ok: false,
      reason: "runtime_busy",
      error: "Cursor ACP prompt is still active",
    });

    expect(lastSpawn).toMatchObject({ args: ["acp", "--trust"] });
    expect(lastSpawn!.args).not.toContain("--print");
    expect(lastSpawn!.args).not.toContain("--resume");
    expect(lastSpawn!.opts).not.toMatchObject({ stdin: "ignore" });
    expect(server.messages.map((message) => message.method)).toEqual([
      "initialize",
      "authenticate",
      "session/new",
      "session/prompt",
      "session/prompt",
    ]);
    expect(server.messages[0]!.params).toMatchObject({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    expect(server.prompts[0]!.params).toEqual({
      sessionId: "cursor-acp-session",
      prompt: [{ type: "text", text: "say hi" }],
    });
    expect(server.prompts[1]!.params).toEqual({
      sessionId: "cursor-acp-session",
      prompt: [{ type: "text", text: "busy" }],
    });
    expect(events).toEqual([{ kind: "session_init", sessionId: "cursor-acp-session", acquisition: { status: "created", evidence: "native_api" } }]);
  });

  it("keeps one root terminal owner across repeated steers and ignores every old response shape", async () => {
    const server = installServer();
    const lane = await new CursorDriver().openLane(baseCtx());
    const events = eventsFrom(lane);
    const root = await lane.start({ text: "root" });
    const firstSteer = await lane.send({ text: "first steer", mode: "busy" });
    const secondSteer = await lane.send({ text: "second steer", mode: "busy" });
    const thirdSteer = await lane.send({ text: "third steer", mode: "busy" });
    const process = spawned[0]!;

    expect(root).toEqual({ ok: true, acceptedAs: "prompt", receipt: "cursor:acp:4" });
    expect(firstSteer).toEqual({ ok: true, acceptedAs: "steer", receipt: "cursor:acp:5" });
    expect(secondSteer).toEqual({ ok: true, acceptedAs: "steer", receipt: "cursor:acp:6" });
    expect(thirdSteer).toEqual({ ok: true, acceptedAs: "steer", receipt: "cursor:acp:7" });
    expect(new Set(server.prompts.map((prompt) => prompt.id)).size).toBe(4);

    emitSessionUpdate(process, { sessionUpdate: "tool_call", toolCallId: "current-tool", title: "Current tool" });
    completePrompt(process, server.prompts[0]!, "cancelled");
    fail(process, server.prompts[1]!, "old prompt failed");
    completePrompt(process, server.prompts[2]!);
    await settle();

    expect(events.filter((event) => event.kind === "error")).toEqual([]);
    expect(events.filter((event) => event.kind === "turn_end")).toEqual([]);
    emitSessionUpdate(process, { sessionUpdate: "tool_call_update", toolCallId: "current-tool", title: "Current tool", status: "completed" });
    expect(events).toContainEqual({ kind: "tool_output", callId: "current-tool", name: "Current tool", outcome: "success" });

    completePrompt(process, server.prompts[3]!, "cancelled");
    await settle();
    expect(events.filter((event) => event.kind === "turn_end")).toEqual([{
      kind: "turn_end",
      sessionId: "cursor-acp-session",
      turnOwner: "cursor:acp:4",
      outcome: "interrupted",
      stopReason: "cancelled",
    }]);

    completePrompt(process, server.prompts[0]!);
    fail(process, server.prompts[1]!, "duplicate old failure");
    await settle();
    expect(events.filter((event) => event.kind === "turn_end")).toHaveLength(1);
    expect(events.filter((event) => event.kind === "runtime_diagnostic")).toHaveLength(2);
  });

  it("rejects busy delivery after the active prompt has finished", async () => {
    const server = installServer();
    const lane = await new CursorDriver().openLane(baseCtx());
    await lane.start({ text: "root" });

    completePrompt(spawned[0]!, server.prompts[0]!);
    await settle();

    await expect(lane.send({ text: "too late", mode: "busy" })).resolves.toEqual({
      ok: false,
      reason: "runtime_busy",
      error: "Cursor ACP has no active prompt to steer",
    });
    expect(server.prompts).toHaveLength(1);
  });

  it(
    "registers a steer before write and waits until both steer and root settle before emitting one turn_end",
    async () => {
    const server = installServer({
      onMessage: (process, message, srv) => {
        if (message.method === "session/prompt" && srv.prompts.length === 1) {
          srv.prompts.push(message);
          respond(process, message, { stopReason: "end_turn" });
          return true;
        }
      },
    });
    const lane = await new CursorDriver().openLane(baseCtx());
    const events = eventsFrom(lane);
    await lane.start({ text: "root" });

    await expect(lane.send({ text: "synchronous steer", mode: "busy" })).resolves.toEqual({
      ok: true,
      acceptedAs: "steer",
      receipt: "cursor:acp:5",
    });
    expect(events.filter((event) => event.kind === "turn_end")).toEqual([]);
    completePrompt(spawned[0]!, server.prompts[0]!);
    await settle();
    expect(events.filter((event) => event.kind === "turn_end")).toEqual([{
      kind: "turn_end",
      stopReason: "end_turn",
      sessionId: "cursor-acp-session",
      turnOwner: "cursor:acp:4",
      outcome: "success",
    }]);
  });

  it("rolls a failed steer write back to the exact previous prompt and tool state", async () => {
    const server = installServer();
    const lane = await new CursorDriver().openLane(baseCtx());
    const events = eventsFrom(lane);
    await lane.start({ text: "root" });
    const process = spawned[0]!;
    emitSessionUpdate(process, { sessionUpdate: "tool_call", toolCallId: "root-tool", title: "Root tool" });
    vi.spyOn(process.stdin, "write").mockImplementationOnce(() => {
      throw new Error("steer write failed");
    });

    await expect(lane.send({ text: "must roll back", mode: "busy" })).rejects.toThrow("steer write failed");
    expect(server.prompts).toHaveLength(1);
    emitSessionUpdate(process, { sessionUpdate: "tool_call_update", toolCallId: "root-tool", title: "Root tool", status: "completed" });
    expect(events).toContainEqual({ kind: "tool_output", callId: "root-tool", name: "Root tool", outcome: "success" });

    completePrompt(process, server.prompts[0]!);
    await settle();
    expect(events.filter((event) => event.kind === "turn_end")).toEqual([{
      kind: "turn_end",
      stopReason: "end_turn",
      sessionId: "cursor-acp-session",
      turnOwner: "cursor:acp:4", outcome: "success" }]);
  });

  it(
    "returns steered RPC error as retryable input_returned while keeping root turn alive until root settles",
    async () => {
    const server = installServer();
    const lane = await new CursorDriver().openLane(baseCtx());
    const events = eventsFrom(lane);
    await lane.start({ text: "root" });
    const steerInputs = [{ commandId: "latest", attemptId: "latest-1" }];
    await lane.send({ text: "latest", mode: "busy", inputs: steerInputs });
    const process = spawned[0]!;

    fail(process, server.prompts[1]!, "latest failed");
    await settle();
    expect(events.filter((event) => event.kind === "error")).toEqual([]);
    expect(events.filter((event) => event.kind === "turn_end")).toEqual([]);
    expect(events).toContainEqual({
      kind: "input_returned",
      inputs: steerInputs,
      evidence: "explicitly_rejected",
      reason: "latest failed",
      retryable: true,
    });
    emitSessionUpdate(process, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "still alive" },
    });
    expect(events).toContainEqual({ kind: "assistant_message_delta", text: "still alive" });

    fail(process, server.prompts[0]!, "root failed");
    await settle();
    expect(events.filter((event) => event.kind === "error")).toEqual([{
      kind: "error",
      code: "cursor.rpc.-32000",
      message: "root failed",
    }]);
    expect(events.filter((event) => event.kind === "turn_end")).toEqual([{
      kind: "turn_end",
      sessionId: "cursor-acp-session",
      turnOwner: "cursor:acp:4",
      outcome: "failed",
    }]);
  });

  it.each([
    { name: "missing", error: { message: "missing code" } },
    { name: "unsafe integer", error: { code: Number.MAX_SAFE_INTEGER + 1, message: "unsafe code" } },
  ])("uses cursor.rpc_error for a prompt RPC error with a $name code", async ({ error }) => {
    const server = installServer();
    const lane = await new CursorDriver().openLane(baseCtx());
    const events = eventsFrom(lane);
    await lane.start({ text: "root" });
    const process = spawned[0]!;

    sendJsonRpc(process, { id: server.prompts[0]!.id, error });
    await settle();

    expect(events.filter((event) => event.kind === "error")).toEqual([{
      kind: "error",
      code: "cursor.rpc_error",
      message: error.message,
    }]);
  });

  it("loads an ACP session without a fresh fallback and returns reset_required for an old incompatible id", async () => {
    killEmitsExit = true;
    const server = installServer({ sessionId: "legacy-print-id", loadError: "Session not found" });
    const lane = await new CursorDriver().openLane(baseCtx({ config: {
      sessionId: "legacy-print-id",
      runtimeConfig: { model: { kind: "default" } },
    } }));
    const { exits } = attachLaneObservers(lane);

    await expect(lane.start({ text: "resume", sessionId: "legacy-print-id" })).resolves.toEqual({
      ok: false,
      reason: "reset_required",
      error: "Cursor session cannot be loaded through ACP; reset this agent to start a new ACP session",
    });
    expect(server.messages.map((message) => message.method)).toEqual([
      "initialize",
      "authenticate",
      "session/load",
    ]);
    expect(server.messages.some((message) => message.method === "session/new")).toBe(false);
    expect(exits).toEqual([]);
  });

  it("keeps the requested id when a successful ACP session/load response does not echo it", async () => {
    const server = installServer({
      sessionId: "persistent-session",
      omitLoadSessionId: true,
      modelOptions: [{ value: "composer-2.5[fast=true]", name: "composer-2.5" }],
    });
    const { lane } = await openCursorLane(namedModelCtx("composer-2.5[fast=true]", "persistent-session"));

    await expect(lane.start({ text: "resume", sessionId: "persistent-session" })).resolves.toMatchObject({ ok: true });
    expect(lane.currentSessionId).toBe("persistent-session");
    expect(server.messages.map((message) => message.method)).toEqual([
      "initialize", "authenticate", "session/load", "session/set_config_option", "session/prompt",
    ]);
    expect(server.messages.find((message) => message.method === "session/load")?.params).toMatchObject({
      sessionId: "persistent-session",
    });
  });

  it("rejects non-missing load failures, invalid new ids, and mismatched resumed ids", async () => {
    installServer({ sessionId: "legacy", loadError: "Permission denied" });
    const { lane: loadFailure } = await openCursorLane({ config: { sessionId: "legacy", runtimeConfig: { model: { kind: "default" } } } });
    await expect(loadFailure.start({ text: "resume", sessionId: "legacy" })).rejects.toThrow("Permission denied");

    installServer({ sessionId: "" });
    const { lane: invalid } = await openCursorLane();
    await expect(invalid.start({ text: "new" })).rejects.toThrow("valid session id");

    installServer({ omitNewSessionId: true });
    const { lane: missing } = await openCursorLane();
    await expect(missing.start({ text: "new" })).rejects.toThrow("valid session id");

    installServer({ sessionId: "different" });
    const { lane: mismatched } = await openCursorLane({
      config: { sessionId: "requested", runtimeConfig: { model: { kind: "default" } } },
    });
    await expect(mismatched.start({ text: "resume", sessionId: "requested" })).resolves.toMatchObject({
      ok: false,
      reason: "reset_required",
      error: expect.stringContaining("loaded a different session"),
    });
  });

  it("times out an unanswered handshake call", async () => {
    const process = fakeProcess();
    const lane = new CursorAcpLane(
      { spawn: async () => ({ process }) },
      baseCtx(),
      { handshakeTimeoutMs: 10 },
    );
    lane.on("runtime_event", () => {});
    lane.on("error", () => {});
    onClientMessage = () => {};

    await expect(lane.start({ text: "timeout" })).rejects.toThrow("Cursor ACP initialize timed out");
  });

  it("preserves acp --trust args with a custom command override and maps authenticate errors/timeouts clearly", async () => {
    installServer();
    const { lane: overrideLane } = await openCursorLane({
      config: {
        runtimeConfig: {
          command: "/custom/bin/cursor-agent",
          model: { kind: "default" },
        },
      },
    });
    await expect(overrideLane.start({ text: "with override" })).resolves.toMatchObject({ ok: true });
    expect(lastSpawn).toMatchObject({
      command: "/custom/bin/cursor-agent",
      args: ["acp", "--trust"],
    });

    // Authenticate RPC failure maps to AcpAuthenticationError (reason: "authentication") with login guidance.
    installServer({
      onMessage: (process, message) => {
        if (message.method === "authenticate") {
          fail(process, message, "Not logged in");
          return true;
        }
      },
    });
    const { lane: authFailLane } = await openCursorLane();
    await expect(authFailLane.start({ text: "auth fail" })).resolves.toEqual({
      ok: false,
      reason: "authentication",
      error: "Cursor authentication failed; run `cursor-agent login` (or set CURSOR_API_KEY) and retry",
    });

    // Authenticate timeout preserves timeout prefix and includes actionable login/network diagnostics.
    const timeoutProc = fakeProcess();
    const timeoutLane = new CursorAcpLane(
      { spawn: async () => ({ process: timeoutProc }) },
      baseCtx(),
      { handshakeTimeoutMs: 10 },
    );
    timeoutLane.on("runtime_event", () => {});
    timeoutLane.on("error", () => {});
    onClientMessage = (process, message) => {
      if (message.method === "initialize") {
        respond(process, message, {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true },
          authMethods: [{ id: "cursor_login", name: "Cursor Login" }],
        });
      }
    };
    await expect(timeoutLane.start({ text: "auth timeout" })).rejects.toThrow(
      "Cursor ACP authenticate timed out; verify sign-in via `cursor-agent login` (or CURSOR_API_KEY) and network access, then retry",
    );
  });

  it("cleans request and prompt ownership when stdin becomes unwritable", async () => {
    const requestProcess = fakeProcess();
    requestProcess.stdin.end();
    const requestLane = new CursorAcpLane({ spawn: async () => ({ process: requestProcess }) }, baseCtx());
    requestLane.on("runtime_event", () => {});
    requestLane.on("error", () => {});
    await expect(requestLane.start({ text: "request write" })).rejects.toThrow("stdin is not writable");

    installServer({
      onNewSession: (process, message) => {
        respond(process, message, { sessionId: "cursor-acp-session", configOptions: [] });
        process.stdin.end();
        return true;
      },
    });
    const promptLane = await new CursorDriver().openLane(baseCtx());
    eventsFrom(promptLane);
    await expect(promptLane.start({ text: "prompt write" })).rejects.toThrow("stdin is not writable");
  });

  it("fails a handshake response that omits both result and error", async () => {
    onClientMessage = (process, message) => {
      if (message.method === "initialize") sendJsonRpc(process, { id: message.id });
    };
    const lane = await new CursorDriver().openLane(baseCtx());
    eventsFrom(lane);
    await expect(lane.start({ text: "missing result" })).rejects.toThrow("response omitted result");
  });

  it("uses the safe fallback for a JSON-RPC error without a message", async () => {
    onClientMessage = (process, message) => {
      if (message.method === "initialize") sendJsonRpc(process, { id: message.id, error: { code: -32000 } });
    };
    const lane = await new CursorDriver().openLane(baseCtx());
    eventsFrom(lane);
    await expect(lane.start({ text: "missing error message" })).rejects.toThrow("Cursor ACP request failed");
  });

  it.each([
    {
      name: "protocol version 1",
      initialize: {
        protocolVersion: 2,
        agentCapabilities: { loadSession: true },
        authMethods: [{ id: "cursor_login" }],
      },
      error: "protocol version 1",
    },
    {
      name: "loadSession capability",
      initialize: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: false },
        authMethods: [{ id: "cursor_login" }],
      },
      error: "persistent session loading",
    },
    {
      name: "Cursor login auth method",
      initialize: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        authMethods: [],
      },
      error: "Cursor login authentication",
    },
  ])("fails the strict handshake closed without $name", async ({ initialize, error }) => {
    const messages: RpcMessage[] = [];
    onClientMessage = (process, message) => {
      messages.push(message);
      if (message.method === "initialize") respond(process, message, initialize);
    };
    const lane = await new CursorDriver().openLane(baseCtx());
    eventsFrom(lane);
    await expect(lane.start({ text: "strict" })).resolves.toMatchObject({
      ok: false,
      reason: "incompatible_configuration",
      error: expect.stringContaining(error),
    });
    expect(messages.map((message) => message.method)).toEqual(["initialize"]);
  });

  it("launches only an exact ACP option value and never maps its display name", async () => {
    const exactValue = "gpt-5.6-sol[reasoning=medium]";
    const server = installServer({ modelOptions: [[{ value: exactValue, name: "gpt-5.6-sol" }]] });
    const { lane } = await openCursorLane(namedModelCtx(exactValue));
    await expect(lane.start({ text: "configured" })).resolves.toMatchObject({ ok: true });
    expect(server.messages.find((message) => message.method === "session/set_config_option")?.params).toEqual({
      sessionId: "cursor-acp-session",
      configId: "model",
      value: exactValue,
    });
    expect(server.prompts).toHaveLength(1);

    const bareNameServer = installServer({ modelOptions: [{ value: exactValue, name: "gpt-5.6-sol" }] });
    const { lane: bareName } = await openCursorLane(namedModelCtx("gpt-5.6-sol"));
    await expect(bareName.start({ text: "configured" })).resolves.toMatchObject({
      ok: false,
      reason: "incompatible_configuration",
      error: expect.stringContaining("gpt-5.6-sol"),
    });
    expect(bareNameServer.messages.some((message) => message.method === "session/set_config_option")).toBe(false);
    expect(bareNameServer.prompts).toHaveLength(0);
  });

  it("fails closed when requested model configuration is absent or rejected", async () => {
    installServer();
    const { lane: absent } = await openCursorLane(namedModelCtx("gpt-5.6-sol"));
    await expect(absent.start({ text: "configured" })).resolves.toMatchObject({
      ok: false,
      reason: "incompatible_configuration",
      error: expect.stringContaining("does not support model configuration"),
    });

    const rejectedServer = installServer({
      modelOptions: [{ value: "gpt-5.6-sol", name: "gpt-5.6-sol" }],
      onMessage: (process, message) => {
        if (message.method === "session/set_config_option") {
          fail(process, message, "rejected");
          return true;
        }
      },
    });
    const { lane: rejected } = await openCursorLane(namedModelCtx("gpt-5.6-sol"));
    await expect(rejected.start({ text: "configured" })).resolves.toMatchObject({
      ok: false,
      reason: "incompatible_configuration",
      error: expect.stringContaining("rejected model configuration"),
    });
    expect(rejectedServer.prompts).toHaveLength(0);
  });

  it.each([
    { name: "missing", result: { configOptions: [] } },
    { name: "mismatched", result: { configOptions: [{ id: "model", currentValue: "other-model" }] } },
  ])("fails before prompt when set_config_option confirmation is $name", async ({ result }) => {
    const server = installServer({
      modelOptions: [{ value: "gpt-5.6-sol", name: "GPT" }],
      onMessage: (process, message) => {
        if (message.method === "session/set_config_option") {
          respond(process, message, result);
          return true;
        }
      },
    });
    const { lane } = await openCursorLane(namedModelCtx("gpt-5.6-sol"));
    await expect(lane.start({ text: "must not prompt" })).resolves.toMatchObject({
      ok: false,
      reason: "incompatible_configuration",
      error: expect.stringContaining("confirm"),
    });
    expect(server.prompts).toHaveLength(0);
  });

  it("settles malformed and failed prompt responses without leaking ownership", async () => {
    const server = installServer();
    const lane = await new CursorDriver().openLane(baseCtx());
    const events = eventsFrom(lane);
    await lane.start({ text: "first" });
    const process = spawned[0]!;

    fail(process, server.prompts[0]!, "Prompt failed", { message: "private vendor detail" });
    await settle();
    expect(events).toContainEqual({
      kind: "error",
      code: "cursor.rpc.-32000",
      message: "Prompt failed: private vendor detail",
    });

    await lane.send({ text: "second", mode: "idle" });
    respond(process, server.prompts[1]!, { stopReason: "unknown" });
    await settle();
    expect(events).toContainEqual({
      kind: "error",
      code: "cursor.invalid_stop_reason",
      message: "Cursor ACP prompt response did not contain a supported stopReason",
    });

    await lane.send({ text: "third", mode: "idle" });
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: server.prompts[2]!.id })}\n`);
    await settle();
    expect(events).toContainEqual({
      kind: "error",
      code: "cursor.invalid_response",
      message: "Cursor ACP response omitted result",
    });

    await lane.send({ text: "fourth", mode: "idle" });
    respond(process, server.prompts[3]!, {
      stopReason: "end_turn",
    });
    await settle();
    expect(events.filter((event) => event.kind === "telemetry")).toEqual([]);
    expect(events.filter((event) => event.kind === "turn_end")).toHaveLength(4);
  });

  it("keeps ten identical root turns on one ACP process and correlates terminals by request id", async () => {
    const server = installServer();
    const lane = await new CursorDriver().openLane(baseCtx());
    const events = eventsFrom(lane);
    for (let turn = 0; turn < 10; turn += 1) {
      const admission = turn === 0
        ? await lane.start({ text: "same" })
        : await lane.send({ text: "same", mode: "idle" });
      expect(admission).toMatchObject({ ok: true, acceptedAs: "prompt" });
      const prompt = server.prompts[turn]!;
      completePrompt(spawned[0]!, prompt);
      await settle();
    }
    expect(spawned).toHaveLength(1);
    expect(server.messages.filter((message) => message.method === "session/new")).toHaveLength(1);
    expect(new Set(server.prompts.map((prompt) => prompt.id)).size).toBe(10);
    expect(events.filter((event) => event.kind === "turn_end")).toHaveLength(10);
  });

  it("ignores duplicate and late prompt responses instead of ending the next turn", async () => {
    const server = installServer();
    const lane = await new CursorDriver().openLane(baseCtx());
    const events = eventsFrom(lane);
    await lane.start({ text: "same" });
    const first = server.prompts[0]!;
    completePrompt(spawned[0]!, first);
    await settle();
    await lane.send({ text: "same", mode: "idle" });
    completePrompt(spawned[0]!, first);
    await settle();
    expect(events.filter((event) => event.kind === "turn_end")).toHaveLength(1);
    expect(events).toContainEqual(expect.objectContaining({ kind: "runtime_diagnostic", severity: "warning" }));
    completePrompt(spawned[0]!, server.prompts[1]!);
    await settle();
    expect(events.filter((event) => event.kind === "turn_end")).toHaveLength(2);
  });

  it("settles a prompt synchronously before dropping a later update in the same stdout chunk", async () => {
    const server = installServer();
    const lane = await new CursorDriver().openLane(baseCtx());
    const events = eventsFrom(lane);
    await lane.start({ text: "wire order" });
    const process = spawned[0]!;
    const prompt = server.prompts[0]!;
    emitSessionUpdate(process, { sessionUpdate: "tool_call", toolCallId: "old-tool", title: "Old tool" });
    process.stdout.write([
      JSON.stringify({ jsonrpc: "2.0", id: prompt.id, result: { stopReason: "end_turn" } }),
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "cursor-acp-session",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "must-not-project" } },
        },
      }),
      "",
    ].join("\n"));

    expect(events.findIndex((event) => event.kind === "turn_end")).toBeGreaterThanOrEqual(0);
    expect(events.some((event) => event.kind === "assistant_message_delta")).toBe(false);
    expect(events.at(-1)).toMatchObject({
      kind: "runtime_diagnostic",
      severity: "warning",
      message: "Cursor ACP emitted a session update without an active prompt",
    });
    await expect(lane.send({ text: "next", mode: "idle" })).resolves.toMatchObject({ ok: true });
    emitSessionUpdate(process, { sessionUpdate: "tool_call_update", toolCallId: "old-tool", title: "Old tool", status: "completed" });
    expect(events.some((event) => event.kind === "tool_output")).toBe(false);
  });

  it("drops a next-tick same-session update after the prompt terminal", async () => {
    const server = installServer();
    const lane = await new CursorDriver().openLane(baseCtx());
    const events = eventsFrom(lane);
    await lane.start({ text: "late update" });
    completePrompt(spawned[0]!, server.prompts[0]!);
    await settle();
    emitSessionUpdate(spawned[0]!, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "must-not-project" } });

    expect(events.some((event) => event.kind === "assistant_message_delta")).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({
      kind: "runtime_diagnostic",
      message: "Cursor ACP emitted a session update without an active prompt",
    }));
  });

  it("answers only allow_once permissions, fails unknown permission types closed, and cancels without killing", async () => {
    const server = installServer();
    const lane = await new CursorDriver().openLane(baseCtx());
    const events = eventsFrom(lane);
    await lane.start({ text: "permissions" });
    const process = spawned[0]!;
    emitPermissionRequest(process, "permission-1", [{ optionId: "vendor-choice-7", kind: "allow_once", name: "Allow once" }]);
    emitPermissionRequest(process, "permission-2", [{ optionId: "allow-always", kind: "allow_always", name: "Allow always" }]);
    await expect(lane.interrupt({ requestId: "cancel-1" })).resolves.toBe(true);

    expect(server.messages).toContainEqual({
      jsonrpc: "2.0",
      id: "permission-1",
      result: { outcome: { outcome: "selected", optionId: "vendor-choice-7" } },
    });
    expect(server.messages).toContainEqual({
      jsonrpc: "2.0",
      id: "permission-2",
      result: { outcome: { outcome: "cancelled" } },
    });
    expect(server.messages).toContainEqual({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: "cursor-acp-session" },
    });
    expect(process.kill).not.toHaveBeenCalled();
    expect(JSON.stringify(events)).not.toContain("vendor-choice-7");
    completePrompt(process, server.prompts[0]!, "cancelled");
    await settle();
    expect(events).toContainEqual(expect.objectContaining({ kind: "turn_end" }));
  });

  it("answers unsupported client requests and diagnoses unknown notifications", async () => {
    const server = installServer();
    const lane = await new CursorDriver().openLane(baseCtx());
    const events = eventsFrom(lane);
    await lane.start({ text: "protocol extensions" });
    const process = spawned[0]!;

    sendJsonRpc(process, { id: "client-request", method: "terminal_create", params: {} });
    sendJsonRpc(process, { method: "vendor_secret", params: {} });

    expect(server.messages).toContainEqual({
      jsonrpc: "2.0",
      id: "client-request",
      error: { code: -32601, message: "Unsupported Cursor ACP client request" },
    });
    expect(events).toContainEqual(expect.objectContaining({
      kind: "runtime_diagnostic",
      message: "Unsupported Cursor ACP client request: terminal_create",
    }));
    expect(events).toContainEqual(expect.objectContaining({
      kind: "runtime_diagnostic",
      message: "Unsupported Cursor ACP notification: vendor_secret",
    }));
    const stderr: string[] = [];
    lane.on("stderr", (text) => stderr.push(text));
    process.stderr.write("  warning from cursor  \n");
    expect(stderr).toEqual(["warning from cursor"]);
  });

  it("fails closed when a client request cannot be written back", async () => {
    installServer();
    const lane = await new CursorDriver().openLane(baseCtx());
    const { errors } = attachLaneObservers(lane);
    await lane.start({ text: "broken response pipe" });
    const process = spawned[0]!;
    process.stdin.end();
    sendJsonRpc(process, { id: "client-request", method: "terminal_create", params: {} });

    await vi.waitFor(() => expect(errors).toContainEqual(
      new Error("Cursor ACP could not answer a client-side protocol request"),
    ));
  });

  it.each([
    { wire: { jsonrpc: "1.0" }, message: "invalid JSON-RPC message" },
    { wire: { jsonrpc: "2.0" }, message: "unrecognized JSON-RPC message" },
  ])("fails closed on an $message", async ({ wire, message }) => {
    installServer();
    const lane = await new CursorDriver().openLane(baseCtx());
    const { errors } = attachLaneObservers(lane);
    await lane.start({ text: "invalid protocol" });

    spawned.at(-1)!.stdout.write(`${JSON.stringify(wire)}\n`);
    await vi.waitFor(() => expect(errors).toContainEqual(new Error(`Cursor ACP emitted an ${message}`)));
  });

  it("cancels permissions outside the active root prompt, including after a same-chunk terminal", async () => {
    const server = installServer({
      onNewSession: (process) => {
        emitPermissionRequest(process, "permission-before-prompt", [{ optionId: "allow-once", kind: "allow_once" }]);
      },
    });
    const lane = await new CursorDriver().openLane(baseCtx());
    const events = eventsFrom(lane);
    await lane.start({ text: "permission fence" });
    const process = spawned[0]!;

    emitPermissionRequest(process, "permission-cross-session", [{ optionId: "allow-once", kind: "allow_once" }], "other-session");
    emitPermissionRequest(process, "permission-unknown-type", [{ optionId: "allow-always", kind: "allow_always" }]);
    process.stdout.write([
      JSON.stringify({ jsonrpc: "2.0", id: server.prompts[0]!.id, result: { stopReason: "end_turn" } }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: "permission-after-terminal",
        method: "session/request_permission",
        params: {
          sessionId: "cursor-acp-session",
          options: [{ optionId: "allow-once", kind: "allow_once" }],
        },
      }),
      "",
    ].join("\n"));

    for (const id of [
      "permission-before-prompt",
      "permission-cross-session",
      "permission-unknown-type",
      "permission-after-terminal",
    ]) {
      expect(server.messages).toContainEqual({
        jsonrpc: "2.0",
        id,
        result: { outcome: { outcome: "cancelled" } },
      });
    }
    expect(events.filter((event) => event.kind === "turn_end")).toHaveLength(1);
  });

  it("rejects malformed allow_once option ids while a root prompt is active", async () => {
    const server = installServer();
    const lane = await new CursorDriver().openLane(baseCtx());
    const events = eventsFrom(lane);
    await lane.start({ text: "malformed permission ids" });
    const process = spawned[0]!;
    const malformed = [
      { id: "permission-missing-id", option: { kind: "allow_once" } },
      { id: "permission-empty-id", option: { optionId: "", kind: "allow_once" } },
      { id: "permission-whitespace-id", option: { optionId: "   ", kind: "allow_once" } },
      { id: "permission-non-string-id", option: { optionId: 7, kind: "allow_once" } },
    ];
    for (const entry of malformed) emitPermissionRequest(process, entry.id, [entry.option]);

    for (const entry of malformed) {
      expect(server.messages).toContainEqual({
        jsonrpc: "2.0",
        id: entry.id,
        result: { outcome: { outcome: "cancelled" } },
      });
    }
    expect(events).toHaveLength(malformed.length + 1);
    expect(events.slice(1)).toEqual(malformed.map(() => expect.objectContaining({
      kind: "runtime_diagnostic",
      severity: "error",
      message: "Cursor ACP permission request was not allowed for the active prompt",
    })));
  });

  it("fences a stop racing the final handshake response before ready or prompt admission", async () => {
    let lane!: RuntimeLane;
    const server = installServer({
      onNewSession: (process, message) => {
        respond(process, message, { sessionId: "cursor-acp-session", configOptions: [] });
        void lane.stop({ reason: "race", forceAfterMs: 0 });
        return true;
      },
    });
    lane = await new CursorDriver().openLane(baseCtx());
    eventsFrom(lane);

    await expect(lane.start({ text: "must not admit" })).rejects.toThrow("start was cancelled");
    expect(server.messages.some((message) => message.method === "session/prompt")).toBe(false);
    expect(spawned[0]!.kill).toHaveBeenCalledOnce();
  });

  it("does not activate when the process exits with the final handshake response", async () => {
    const server = installServer({
      onNewSession: (process, message) => {
        respond(process, message, { sessionId: "cursor-acp-session", configOptions: [] });
        process.finish(17, null);
        return true;
      },
    });
    const lane = await new CursorDriver().openLane(baseCtx());
    const { exits } = attachLaneObservers(lane);

    await expect(lane.start({ text: "must not admit" })).rejects.toThrow("process exited during startup");
    expect(server.messages.some((message) => message.method === "session/prompt")).toBe(false);
    expect(exits).toEqual([]);
    expect(spawned[0]!.kill).not.toHaveBeenCalled();
  });

  it("keeps a pre-spawn stop durable and terminates the eventual process exactly once", async () => {
    const spawnGate = deferred<{ process: FakeProcess }>();
    const driver = new CursorDriver();
    vi.spyOn(driver, "spawn").mockReturnValue(spawnGate.promise);
    const lane = await driver.openLane(baseCtx());
    eventsFrom(lane);
    const starting = lane.start({ text: "must not admit" });
    await settle();
    const stopping = lane.stop({ reason: "race", forceAfterMs: 0 });
    const process = fakeProcess();
    spawnGate.resolve({ process });

    await expect(stopping).resolves.toBeUndefined();
    await expect(starting).rejects.toThrow("start was cancelled");
    expect(process.kill).toHaveBeenCalledOnce();
  });

  it("keeps the public session idle when a late Cursor update follows the terminal", async () => {
    const server = installServer();
    const { session } = await openPublicCursorSession("cursor-acp-public-late-update");
    await expect(session.start({ id: "one", kind: "user", text: "public" }))
      .resolves.toMatchObject({ status: "accepted" });
    completePrompt(spawned[0]!, server.prompts[0]!);
    await settle();
    emitSessionUpdate(spawned[0]!, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "must-not-resurrect" } });
    await settle();

    expect(session.snapshot()).toMatchObject({ state: "idle", activeTurn: undefined });
    await session.stop({ reason: "shutdown", forceAfterMs: 0 });
  });

  it("closes an active public session on process error without exit and deduplicates a later exit", async () => {
    installServer();
    const { session, host } = await openPublicCursorSession("cursor-acp-public-error-only");
    await expect(session.start({ id: "one", kind: "user", text: "public" }))
      .resolves.toMatchObject({ status: "accepted" });
    const process = spawned[0]!;

    process.emit("error", new Error("EIO"));
    process.emit("error", new Error("duplicate"));

    await expect(session.closed).resolves.toMatchObject({
      outcome: "crashed",
      exitCode: null,
      signal: null,
    });
    expect(process.kill).toHaveBeenCalledOnce();
    expect(host.releases).toHaveLength(1);

    process.finish(17, null);
    process.emit("error", new Error("late"));
    await settle();
    expect(process.kill).toHaveBeenCalledOnce();
    expect(host.releases).toHaveLength(1);
  });

  it("projects same-session updates, scrubs unknown updates, and ignores cross-session content", async () => {
    installServer();
    const lane = await new CursorDriver().openLane(baseCtx());
    const events = eventsFrom(lane);
    await lane.start({ text: "updates" });
    const process = spawned[0]!;
    emitSessionUpdate(process, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } });
    emitSessionUpdate(process, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
    emitSessionUpdate(process, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "echo" } });
    emitSessionUpdate(process, { sessionUpdate: "tool_call", toolCallId: "tool-1", title: "Read", rawInput: { path: "README.md" } });
    emitSessionUpdate(process, { sessionUpdate: "tool_call_update", toolCallId: "tool-1", title: "Read", status: "completed" });
    emitSessionUpdate(process, { sessionUpdate: "tool_call", toolCallId: 42, title: "bad" });
    emitSessionUpdate(process, { sessionUpdate: "plan" });
    emitSessionUpdate(process, { sessionUpdate: "usage_update", used: 100, size: 200_000 });
    emitSessionUpdate(process, { sessionUpdate: "secret=value" });
    emitSessionUpdate(process, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "must-not-project" } }, "other-session");

    expect(events).toContainEqual({ kind: "assistant_message_delta", text: "hello" });
    expect(events).toContainEqual({ kind: "assistant_reasoning_delta", text: "thinking" });
    expect(events).toContainEqual({ kind: "tool_call", callId: "tool-1", name: "Read", input: { path: "README.md" } });
    expect(events).toContainEqual({ kind: "tool_output", callId: "tool-1", name: "Read", outcome: "success" });
    expect(events).toContainEqual({ kind: "internal_progress", source: "cursor.acp", itemType: "plan" });
    expect(events).toContainEqual(expect.objectContaining({
      kind: "runtime_diagnostic",
      message: "Cursor ACP emitted a malformed tool_call update",
    }));
    expect(events.filter((e) => e.kind === "runtime_diagnostic" && e.message.includes("usage_update"))).toEqual([]);
    expect(JSON.stringify(events)).not.toContain("secret=value");
    expect(JSON.stringify(events)).not.toContain("must-not-project");
  });

  it("turns an activated process error into one killed crash exit", async () => {
    const server = installServer();
    const lane = await new CursorDriver().openLane(baseCtx());
    const { errors, exits } = attachLaneObservers(lane);
    await lane.start({ text: "crash" });
    await lane.send({ text: "first steer", mode: "busy" });
    await lane.send({ text: "second steer", mode: "busy" });
    const process = spawned[0]!;
    const internals = lane as unknown as {
      pending: Map<number, unknown>;
      currentPromptRequestId: number | null;
      terminalOwner: string | null;
    };
    expect(server.prompts).toHaveLength(3);
    expect(internals.pending.size).toBe(3);

    process.emit("error", new Error("EIO"));
    process.emit("error", new Error("duplicate"));
    await settle();

    expect(errors).toEqual([new Error("EIO")]);
    expect(exits).toEqual([{ code: null, signal: null, reason: "runtime_exit" }]);
    expect(process.kill).toHaveBeenCalledOnce();
    expect(internals.pending.size).toBe(0);
    expect(internals.currentPromptRequestId).toBeNull();
    expect(internals.terminalOwner).toBeNull();

    process.finish(17, null);
    process.emit("error", new Error("late"));
    expect(exits).toHaveLength(1);
    expect(errors).toHaveLength(1);
    expect(process.kill).toHaveBeenCalledOnce();
  });

  it("ignores a process error after an authoritative exit", async () => {
    const server = installServer();
    const lane = await new CursorDriver().openLane(baseCtx());
    const { errors, exits } = attachLaneObservers(lane);
    await lane.start({ text: "crash" });
    await lane.send({ text: "first steer", mode: "busy" });
    await lane.send({ text: "second steer", mode: "busy" });
    const process = spawned[0]!;
    const internals = lane as unknown as {
      pending: Map<number, unknown>;
      currentPromptRequestId: number | null;
      terminalOwner: string | null;
    };
    expect(server.prompts).toHaveLength(3);
    expect(internals.pending.size).toBe(3);

    process.finish(17, null);
    process.emit("error", new Error("late"));

    expect(exits).toEqual([{ code: 17, signal: null, reason: "runtime_exit" }]);
    expect(errors).toEqual([]);
    expect(process.kill).not.toHaveBeenCalled();
    expect(internals.pending.size).toBe(0);
    expect(internals.currentPromptRequestId).toBeNull();
    expect(internals.terminalOwner).toBeNull();
  });

  it("keeps requested stop ownership when the process errors during cleanup", async () => {
    installServer();
    const lane = await new CursorDriver().openLane(baseCtx());
    const { errors, exits } = attachLaneObservers(lane);
    await lane.start({ text: "stop" });
    const process = spawned[0]!;

    const stopping = lane.stop({ reason: "test", forceAfterMs: 0 });
    process.emit("error", new Error("EIO"));
    await stopping;

    expect(errors).toEqual([new Error("EIO")]);
    expect(exits).toEqual([]);
    expect(process.kill).toHaveBeenCalledOnce();
  });

  it("kills the detached ACP group even after its root handle is already terminal", async () => {
    installServer();
    const lane = await new CursorDriver().openLane(baseCtx());
    eventsFrom(lane);
    await lane.start({ text: "stop" });
    const process = spawned[0]!;
    Object.defineProperty(process, "pid", { value: 41_001, configurable: true });
    process.finish(0, null);

    await lane.stop({ reason: "test", forceAfterMs: 0 });

    expect(killProcessTree).toHaveBeenCalledWith(41_001, { graceMs: 0 });
    expect(process.kill).not.toHaveBeenCalled();
  });

  it("keeps a handshake process error under failed-start ownership", async () => {
    const { starting, process, errors, exits } = await startPendingHandshake();
    process.emit("error", new Error("EIO"));

    await expect(starting).rejects.toThrow("EIO");
    expect(errors).toEqual([new Error("EIO")]);
    expect(exits).toEqual([]);
    expect(process.kill).toHaveBeenCalledOnce();
  });

  it("keeps same-tick handshake error then exit under failed-start ownership", async () => {
    const { starting, process, errors, exits } = await startPendingHandshake();
    process.emit("error", new Error("EIO"));
    process.finish(17, null);

    await expect(starting).rejects.toThrow("EIO");
    expect(errors).toEqual([new Error("EIO")]);
    expect(exits).toEqual([]);
    expect(process.kill).not.toHaveBeenCalled();
  });

  it("keeps a bare handshake exit under failed-start ownership", async () => {
    const { starting, process, errors, exits } = await startPendingHandshake();
    process.finish(17, null);

    await expect(starting).rejects.toThrow("Cursor ACP process exited");
    expect(errors).toEqual([]);
    expect(exits).toEqual([]);
    expect(process.kill).not.toHaveBeenCalled();
  });

  it("fails malformed JSON and reports an unexpected ACP process exit", async () => {
    installServer();
    const lane = await new CursorDriver().openLane(baseCtx());
    const { errors, exits } = attachLaneObservers(lane);
    await lane.start({ text: "bad protocol" });
    spawned[0]!.stdout.write("{not-json}\n");
    expect(errors).toHaveLength(1);

    installServer();
    const crashed = await new CursorDriver().openLane(baseCtx());
    const crashedObs = attachLaneObservers(crashed);
    await crashed.start({ text: "crash" });
    spawned[1]!.finish(17, null);
    expect([...exits, ...crashedObs.exits]).toContainEqual({ code: 17, signal: null, reason: "runtime_exit" });
  });

  it("treats empty Cursor model catalog options as transient_start_failure and retries via SDK while keeping populated mismatches fast-failing", async () => {
    installServer({ modelOptions: [] });
    const emptyLane = await new CursorDriver().openLane(baseCtx({
      config: { runtimeConfig: { model: { kind: "named", name: "gpt-5.6-sol" } } },
    }));
    eventsFrom(emptyLane);
    await expect(emptyLane.start({ text: "empty" })).resolves.toMatchObject({
      ok: false,
      reason: "transient_start_failure",
      error: expect.stringContaining("model catalog is temporarily unavailable"),
    });

    let attempt = 0;
    const populatedOptions = [{ value: "gpt-5.6-sol", name: "GPT 5.6" }];
    installServer({
      onNewSession: (process, message) => {
        const currentAttempt = attempt++;
        respond(process, message, {
          sessionId: `cursor-sess-${currentAttempt}`,
          configOptions: [{
            id: "model",
            type: "select",
            currentValue: currentAttempt === 0 ? "" : "gpt-5.6-sol",
            options: currentAttempt === 0 ? [] : populatedOptions,
          }],
        });
        return true;
      },
      onMessage: (process, message) => {
        if (message.method === "session/set_config_option") {
          const params = message.params as { value?: string } | undefined;
          respond(process, message, {
            configOptions: [{ id: "model", type: "select", currentValue: String(params?.value ?? ""), options: populatedOptions }],
          });
          return true;
        }
      },
    });
    const { session } = await openPublicCursorSession("cursor-retry", { kind: "named", name: "gpt-5.6-sol" });
    try {
      expect(await session.start({ id: "retry", kind: "user", text: "hi" })).toMatchObject({ status: "accepted" });
      expect(attempt).toBe(2);
    } finally {
      await session.stop({ reason: "shutdown", forceAfterMs: 0 });
      await session.closed;
    }
  });
});
