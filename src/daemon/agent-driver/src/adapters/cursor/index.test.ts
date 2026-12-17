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

function installServer(options: {
  sessionId?: string;
  loadError?: string;
  omitLoadSessionId?: boolean;
  omitNewSessionId?: boolean;
  modelOptions?: unknown[];
} = {}): FakeServer {
  const messages: RpcMessage[] = [];
  const prompts: RpcMessage[] = [];
  const sessionId = options.sessionId ?? "cursor-acp-session";
  onClientMessage = (process, message) => {
    messages.push(message);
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
  return { messages, prompts };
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

  it("keeps runtime health healthy when ACP catalog discovery fails", async () => {
    await expect(new CursorDriver(async () => { throw new Error("ETIMEDOUT"); }).probe(process.execPath))
      .resolves.toMatchObject({ status: "healthy", reasoning: undefined });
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

    expect(lastSpawn).toMatchObject({ args: ["acp"] });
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

    process.stdout.write(`${JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "cursor-acp-session",
        update: { sessionUpdate: "tool_call", toolCallId: "current-tool", title: "Current tool" },
      },
    })}\n`);
    completePrompt(process, server.prompts[0]!, "cancelled");
    fail(process, server.prompts[1]!, "old prompt failed");
    completePrompt(process, server.prompts[2]!);
    await settle();

    expect(events.filter((event) => event.kind === "error")).toEqual([]);
    expect(events.filter((event) => event.kind === "turn_end")).toEqual([]);
    process.stdout.write(`${JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "cursor-acp-session",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "current-tool",
          title: "Current tool",
          status: "completed",
        },
      },
    })}\n`);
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

  it("registers a steer before write so a synchronous response owns the current prompt", async () => {
    const server = installServer();
    const lane = await new CursorDriver().openLane(baseCtx());
    const events = eventsFrom(lane);
    await lane.start({ text: "root" });
    const original = onClientMessage;
    onClientMessage = (process, message) => {
      original(process, message);
      if (message.method === "session/prompt" && server.prompts.length === 2) {
        respond(process, message, { stopReason: "end_turn" });
      }
    };

    await expect(lane.send({ text: "synchronous steer", mode: "busy" })).resolves.toEqual({
      ok: true,
      acceptedAs: "steer",
      receipt: "cursor:acp:5",
    });
    expect(events.filter((event) => event.kind === "turn_end")).toEqual([{
      kind: "turn_end",
      stopReason: "end_turn",
      sessionId: "cursor-acp-session",
      turnOwner: "cursor:acp:4", outcome: "success" }]);
    completePrompt(spawned[0]!, server.prompts[0]!);
    await settle();
    expect(events.filter((event) => event.kind === "turn_end")).toHaveLength(1);
  });

  it("rolls a failed steer write back to the exact previous prompt and tool state", async () => {
    const server = installServer();
    const lane = await new CursorDriver().openLane(baseCtx());
    const events = eventsFrom(lane);
    await lane.start({ text: "root" });
    const process = spawned[0]!;
    process.stdout.write(`${JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "cursor-acp-session",
        update: { sessionUpdate: "tool_call", toolCallId: "root-tool", title: "Root tool" },
      },
    })}\n`);
    vi.spyOn(process.stdin, "write").mockImplementationOnce(() => {
      throw new Error("steer write failed");
    });

    await expect(lane.send({ text: "must roll back", mode: "busy" })).rejects.toThrow("steer write failed");
    expect(server.prompts).toHaveLength(1);
    process.stdout.write(`${JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "cursor-acp-session",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "root-tool",
          title: "Root tool",
          status: "completed",
        },
      },
    })}\n`);
    expect(events).toContainEqual({ kind: "tool_output", callId: "root-tool", name: "Root tool", outcome: "success" });

    completePrompt(process, server.prompts[0]!);
    await settle();
    expect(events.filter((event) => event.kind === "turn_end")).toEqual([{
      kind: "turn_end",
      stopReason: "end_turn",
      sessionId: "cursor-acp-session",
      turnOwner: "cursor:acp:4", outcome: "success" }]);
  });

  it("lets only the latest prompt RPC error fail the root turn", async () => {
    const server = installServer();
    const lane = await new CursorDriver().openLane(baseCtx());
    const events = eventsFrom(lane);
    await lane.start({ text: "root" });
    await lane.send({ text: "latest", mode: "busy" });
    const process = spawned[0]!;

    fail(process, server.prompts[1]!, "latest failed");
    await settle();
    expect(events.filter((event) => event.kind === "error")).toEqual([{
      kind: "error",
      code: "cursor.rpc.-32000",
      message: "latest failed",
    }]);
    expect(events.filter((event) => event.kind === "turn_end")).toEqual([{
      kind: "turn_end",
      sessionId: "cursor-acp-session",
      turnOwner: "cursor:acp:4", outcome: "failed" }]);

    fail(process, server.prompts[0]!, "old failed later");
    await settle();
    expect(events.filter((event) => event.kind === "error")).toHaveLength(1);
    expect(events.filter((event) => event.kind === "turn_end")).toHaveLength(1);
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

    process.stdout.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: server.prompts[0]!.id,
      error,
    })}\n`);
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
    eventsFrom(lane);
    const exits: unknown[] = [];
    lane.on("exit", (exit) => exits.push(exit));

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
    const lane = await new CursorDriver().openLane(baseCtx({ config: {
      sessionId: "persistent-session",
      runtimeConfig: { model: { kind: "named", name: "composer-2.5[fast=true]" } },
    } }));
    eventsFrom(lane);

    await expect(lane.start({ text: "resume", sessionId: "persistent-session" })).resolves.toMatchObject({
      ok: true,
    });
    expect(lane.currentSessionId).toBe("persistent-session");
    expect(server.messages.map((message) => message.method)).toEqual([
      "initialize",
      "authenticate",
      "session/load",
      "session/set_config_option",
      "session/prompt",
    ]);
    expect(server.messages.find((message) => message.method === "session/load")?.params).toMatchObject({
      sessionId: "persistent-session",
    });
  });

  it("rejects non-missing load failures, invalid new ids, and mismatched resumed ids", async () => {
    installServer({ sessionId: "legacy", loadError: "Permission denied" });
    const loadFailure = await new CursorDriver().openLane(baseCtx({ config: {
      sessionId: "legacy",
      runtimeConfig: { model: { kind: "default" } },
    } }));
    eventsFrom(loadFailure);
    await expect(loadFailure.start({ text: "resume", sessionId: "legacy" }))
      .rejects.toThrow("Permission denied");

    installServer({ sessionId: "" });
    const invalid = await new CursorDriver().openLane(baseCtx());
    eventsFrom(invalid);
    await expect(invalid.start({ text: "new" })).rejects.toThrow("valid session id");

    installServer({ omitNewSessionId: true });
    const missing = await new CursorDriver().openLane(baseCtx());
    eventsFrom(missing);
    await expect(missing.start({ text: "new" })).rejects.toThrow("valid session id");

    installServer({ sessionId: "different" });
    const mismatched = await new CursorDriver().openLane(baseCtx({ config: {
      sessionId: "requested",
      runtimeConfig: { model: { kind: "default" } },
    } }));
    eventsFrom(mismatched);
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

  it("cleans request and prompt ownership when stdin becomes unwritable", async () => {
    const requestProcess = fakeProcess();
    requestProcess.stdin.end();
    const requestLane = new CursorAcpLane({ spawn: async () => ({ process: requestProcess }) }, baseCtx());
    requestLane.on("runtime_event", () => {});
    requestLane.on("error", () => {});
    await expect(requestLane.start({ text: "request write" })).rejects.toThrow("stdin is not writable");

    installServer();
    const original = onClientMessage;
    onClientMessage = (process, message) => {
      original(process, message);
      if (message.method === "session/new") process.stdin.end();
    };
    const promptLane = await new CursorDriver().openLane(baseCtx());
    eventsFrom(promptLane);
    await expect(promptLane.start({ text: "prompt write" })).rejects.toThrow("stdin is not writable");
  });

  it("fails a handshake response that omits both result and error", async () => {
    onClientMessage = (process, message) => {
      if (message.method === "initialize") {
        process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id })}\n`);
      }
    };
    const lane = await new CursorDriver().openLane(baseCtx());
    eventsFrom(lane);
    await expect(lane.start({ text: "missing result" })).rejects.toThrow("response omitted result");
  });

  it("uses the safe fallback for a JSON-RPC error without a message", async () => {
    onClientMessage = (process, message) => {
      if (message.method === "initialize") {
        process.stdout.write(`${JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32000 },
        })}\n`);
      }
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
    const server = installServer({
      modelOptions: [[{ value: exactValue, name: "gpt-5.6-sol" }]],
    });
    const lane = await new CursorDriver().openLane(baseCtx({
      config: { runtimeConfig: { model: { kind: "named", name: exactValue } } },
    }));
    eventsFrom(lane);
    await expect(lane.start({ text: "configured" })).resolves.toMatchObject({ ok: true });
    expect(server.messages.find((message) => message.method === "session/set_config_option")?.params).toEqual({
      sessionId: "cursor-acp-session",
      configId: "model",
      value: exactValue,
    });
    expect(server.prompts).toHaveLength(1);

    const bareNameServer = installServer({
      modelOptions: [{ value: exactValue, name: "gpt-5.6-sol" }],
    });
    const bareName = await new CursorDriver().openLane(baseCtx({
      config: { runtimeConfig: { model: { kind: "named", name: "gpt-5.6-sol" } } },
    }));
    eventsFrom(bareName);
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
    const absent = await new CursorDriver().openLane(baseCtx({
      config: { runtimeConfig: { model: { kind: "named", name: "gpt-5.6-sol" } } },
    }));
    eventsFrom(absent);
    await expect(absent.start({ text: "configured" })).resolves.toMatchObject({
      ok: false,
      reason: "incompatible_configuration",
      error: expect.stringContaining("does not support model configuration"),
    });

    const rejectedServer = installServer({ modelOptions: [{ value: "gpt-5.6-sol", name: "gpt-5.6-sol" }] });
    const original = onClientMessage;
    onClientMessage = (process, message) => {
      if (message.method === "session/set_config_option") fail(process, message, "rejected");
      else original(process, message);
    };
    const rejected = await new CursorDriver().openLane(baseCtx({
      config: { runtimeConfig: { model: { kind: "named", name: "gpt-5.6-sol" } } },
    }));
    eventsFrom(rejected);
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
    const server = installServer({ modelOptions: [{ value: "gpt-5.6-sol", name: "GPT" }] });
    const original = onClientMessage;
    onClientMessage = (process, message) => {
      if (message.method === "session/set_config_option") respond(process, message, result);
      else original(process, message);
    };
    const lane = await new CursorDriver().openLane(baseCtx({
      config: { runtimeConfig: { model: { kind: "named", name: "gpt-5.6-sol" } } },
    }));
    eventsFrom(lane);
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
    process.stdout.write(`${JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "cursor-acp-session",
        update: { sessionUpdate: "tool_call", toolCallId: "old-tool", title: "Old tool" },
      },
    })}\n`);
    process.stdout.write([
      JSON.stringify({ jsonrpc: "2.0", id: prompt.id, result: { stopReason: "end_turn" } }),
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "cursor-acp-session",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "must-not-project" },
          },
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
    process.stdout.write(`${JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "cursor-acp-session",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "old-tool",
          title: "Old tool",
          status: "completed",
        },
      },
    })}\n`);
    expect(events.some((event) => event.kind === "tool_output")).toBe(false);
  });

  it("drops a next-tick same-session update after the prompt terminal", async () => {
    const server = installServer();
    const lane = await new CursorDriver().openLane(baseCtx());
    const events = eventsFrom(lane);
    await lane.start({ text: "late update" });
    completePrompt(spawned[0]!, server.prompts[0]!);
    await settle();
    spawned[0]!.stdout.write(`${JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "cursor-acp-session",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "must-not-project" },
        },
      },
    })}\n`);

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
    process.stdout.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: "permission-1",
      method: "session/request_permission",
      params: {
        sessionId: "cursor-acp-session",
        options: [{ optionId: "vendor-choice-7", kind: "allow_once", name: "Allow once" }],
      },
    })}\n`);
    process.stdout.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: "permission-2",
      method: "session/request_permission",
      params: {
        sessionId: "cursor-acp-session",
        options: [{ optionId: "allow-always", kind: "allow_always", name: "Allow always" }],
      },
    })}\n`);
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

    process.stdout.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: "client-request",
      method: "terminal_create",
      params: {},
    })}\n`);
    process.stdout.write(`${JSON.stringify({
      jsonrpc: "2.0",
      method: "vendor_secret",
      params: {},
    })}\n`);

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
    const errors: Error[] = [];
    lane.on("runtime_event", () => {});
    lane.on("error", (error) => errors.push(error instanceof Error ? error : new Error(String(error))));
    await lane.start({ text: "broken response pipe" });
    const process = spawned[0]!;
    process.stdin.end();
    process.stdout.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: "client-request",
      method: "terminal_create",
      params: {},
    })}\n`);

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
    const errors: Error[] = [];
    lane.on("runtime_event", () => {});
    lane.on("error", (error) => errors.push(error instanceof Error ? error : new Error(String(error))));
    await lane.start({ text: "invalid protocol" });

    spawned.at(-1)!.stdout.write(`${JSON.stringify(wire)}\n`);
    await vi.waitFor(() => expect(errors).toContainEqual(new Error(`Cursor ACP emitted an ${message}`)));
  });

  it("cancels permissions outside the active root prompt, including after a same-chunk terminal", async () => {
    const messages: RpcMessage[] = [];
    const prompts: RpcMessage[] = [];
    onClientMessage = (process, message) => {
      messages.push(message);
      if (message.method === "initialize") {
        respond(process, message, {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true },
          authMethods: [{ id: "cursor_login" }],
        });
      } else if (message.method === "authenticate") {
        respond(process, message, {});
      } else if (message.method === "session/new") {
        process.stdout.write(`${JSON.stringify({
          jsonrpc: "2.0",
          id: "permission-before-prompt",
          method: "session/request_permission",
          params: {
            sessionId: "cursor-acp-session",
            options: [{ optionId: "allow-once", kind: "allow_once" }],
          },
        })}\n`);
        respond(process, message, { sessionId: "cursor-acp-session", configOptions: [] });
      } else if (message.method === "session/prompt") {
        prompts.push(message);
      }
    };
    const lane = await new CursorDriver().openLane(baseCtx());
    const events = eventsFrom(lane);
    await lane.start({ text: "permission fence" });
    const process = spawned[0]!;

    process.stdout.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: "permission-cross-session",
      method: "session/request_permission",
      params: {
        sessionId: "other-session",
        options: [{ optionId: "allow-once", kind: "allow_once" }],
      },
    })}\n`);
    process.stdout.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: "permission-unknown-type",
      method: "session/request_permission",
      params: {
        sessionId: "cursor-acp-session",
        options: [{ optionId: "allow-always", kind: "allow_always" }],
      },
    })}\n`);
    process.stdout.write([
      JSON.stringify({ jsonrpc: "2.0", id: prompts[0]!.id, result: { stopReason: "end_turn" } }),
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
      expect(messages).toContainEqual({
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
    for (const entry of malformed) {
      process.stdout.write(`${JSON.stringify({
        jsonrpc: "2.0",
        id: entry.id,
        method: "session/request_permission",
        params: { sessionId: "cursor-acp-session", options: [entry.option] },
      })}\n`);
    }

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
    const messages: RpcMessage[] = [];
    let lane!: RuntimeLane;
    onClientMessage = (process, message) => {
      messages.push(message);
      if (message.method === "initialize") {
        respond(process, message, {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true },
          authMethods: [{ id: "cursor_login" }],
        });
      } else if (message.method === "authenticate") {
        respond(process, message, {});
      } else if (message.method === "session/new") {
        respond(process, message, { sessionId: "cursor-acp-session", configOptions: [] });
        void lane.stop({ reason: "race", forceAfterMs: 0 });
      }
    };
    lane = await new CursorDriver().openLane(baseCtx());
    eventsFrom(lane);

    await expect(lane.start({ text: "must not admit" })).rejects.toThrow("start was cancelled");
    expect(messages.some((message) => message.method === "session/prompt")).toBe(false);
    expect(spawned[0]!.kill).toHaveBeenCalledOnce();
  });

  it("does not activate when the process exits with the final handshake response", async () => {
    const messages: RpcMessage[] = [];
    onClientMessage = (process, message) => {
      messages.push(message);
      if (message.method === "initialize") {
        respond(process, message, {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true },
          authMethods: [{ id: "cursor_login" }],
        });
      } else if (message.method === "authenticate") {
        respond(process, message, {});
      } else if (message.method === "session/new") {
        respond(process, message, { sessionId: "cursor-acp-session", configOptions: [] });
        process.finish(17, null);
      }
    };
    const lane = await new CursorDriver().openLane(baseCtx());
    const exits: unknown[] = [];
    lane.on("error", () => {});
    lane.on("runtime_event", () => {});
    lane.on("exit", (exit) => exits.push(exit));

    await expect(lane.start({ text: "must not admit" })).rejects.toThrow("process exited during startup");
    expect(messages.some((message) => message.method === "session/prompt")).toBe(false);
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
    const host = createFakeAgentDriverHost();
    const workingDirectory = mkdtempSync(join(tmpdir(), "cursor-acp-public-test-"));
    temporaryDirectories.push(workingDirectory);
    const opened = await createAgentDriverSdk({ host }).open({
      backend: "cursor",
      config: { model: { kind: "default" } },
      launch: {
        workingDirectory,
        instructions: { format: "markdown", content: "" },
        launchId: "cursor-acp-public-late-update",
      },
    });
    if (!opened.ok) throw new Error(opened.error.message);
    await expect(opened.session.start({ id: "one", kind: "user", text: "public" }))
      .resolves.toMatchObject({ status: "accepted" });
    completePrompt(spawned[0]!, server.prompts[0]!);
    await settle();
    spawned[0]!.stdout.write(`${JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "cursor-acp-session",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "must-not-resurrect" },
        },
      },
    })}\n`);
    await settle();

    expect(opened.session.snapshot()).toMatchObject({ state: "idle", activeTurn: undefined });
    await opened.session.stop({ reason: "shutdown", forceAfterMs: 0 });
  });

  it("closes an active public session on process error without exit and deduplicates a later exit", async () => {
    installServer();
    const host = createFakeAgentDriverHost();
    const workingDirectory = mkdtempSync(join(tmpdir(), "cursor-acp-public-error-test-"));
    temporaryDirectories.push(workingDirectory);
    const opened = await createAgentDriverSdk({ host }).open({
      backend: "cursor",
      config: { model: { kind: "default" } },
      launch: {
        workingDirectory,
        instructions: { format: "markdown", content: "" },
        launchId: "cursor-acp-public-error-only",
      },
    });
    if (!opened.ok) throw new Error(opened.error.message);
    await expect(opened.session.start({ id: "one", kind: "user", text: "public" }))
      .resolves.toMatchObject({ status: "accepted" });
    const process = spawned[0]!;

    process.emit("error", new Error("EIO"));
    process.emit("error", new Error("duplicate"));

    await expect(opened.session.closed).resolves.toMatchObject({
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
    const server = installServer();
    const lane = await new CursorDriver().openLane(baseCtx());
    const events = eventsFrom(lane);
    await lane.start({ text: "updates" });
    const process = spawned[0]!;
    const update = (sessionId: string, body: RpcMessage) => process.stdout.write(`${JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: body },
    })}\n`);
    update("cursor-acp-session", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "hello" },
    });
    update("cursor-acp-session", {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "thinking" },
    });
    update("cursor-acp-session", {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "echo" },
    });
    update("cursor-acp-session", {
      sessionUpdate: "tool_call",
      toolCallId: "tool-1",
      title: "Read",
      rawInput: { path: "README.md" },
    });
    update("cursor-acp-session", {
      sessionUpdate: "tool_call_update",
      toolCallId: "tool-1",
      title: "Read",
      status: "completed",
    });
    update("cursor-acp-session", { sessionUpdate: "tool_call", toolCallId: 42, title: "bad" });
    update("cursor-acp-session", { sessionUpdate: "plan" });
    update("cursor-acp-session", { sessionUpdate: "secret=value" });
    update("other-session", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "must-not-project" },
    });

    expect(events).toContainEqual({ kind: "assistant_message_delta", text: "hello" });
    expect(events).toContainEqual({ kind: "assistant_reasoning_delta", text: "thinking" });
    expect(events).toContainEqual({ kind: "tool_call", callId: "tool-1", name: "Read", input: { path: "README.md" } });
    expect(events).toContainEqual({ kind: "tool_output", callId: "tool-1", name: "Read", outcome: "success" });
    expect(events).toContainEqual({ kind: "internal_progress", source: "cursor.acp", itemType: "plan" });
    expect(events).toContainEqual(expect.objectContaining({
      kind: "runtime_diagnostic",
      message: "Cursor ACP emitted a malformed tool_call update",
    }));
    expect(JSON.stringify(events)).not.toContain("secret=value");
    expect(JSON.stringify(events)).not.toContain("must-not-project");
  });

  it("turns an activated process error into one killed crash exit", async () => {
    const server = installServer();
    const lane = await new CursorDriver().openLane(baseCtx());
    const errors: Error[] = [];
    const exits: unknown[] = [];
    lane.on("error", (error) => errors.push(error instanceof Error ? error : new Error(String(error))));
    lane.on("runtime_event", () => {});
    lane.on("exit", (exit) => exits.push(exit));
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
    const errors: Error[] = [];
    const exits: unknown[] = [];
    lane.on("error", (error) => errors.push(error instanceof Error ? error : new Error(String(error))));
    lane.on("runtime_event", () => {});
    lane.on("exit", (exit) => exits.push(exit));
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
    const errors: Error[] = [];
    const exits: unknown[] = [];
    lane.on("error", (error) => errors.push(error instanceof Error ? error : new Error(String(error))));
    lane.on("runtime_event", () => {});
    lane.on("exit", (exit) => exits.push(exit));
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
    const messages: RpcMessage[] = [];
    onClientMessage = (_process, message) => { messages.push(message); };
    const lane = await new CursorDriver().openLane(baseCtx());
    const errors: Error[] = [];
    const exits: unknown[] = [];
    lane.on("error", (error) => errors.push(error instanceof Error ? error : new Error(String(error))));
    lane.on("runtime_event", () => {});
    lane.on("exit", (exit) => exits.push(exit));
    const starting = lane.start({ text: "must not admit" });
    await vi.waitFor(() => expect(messages.map((message) => message.method)).toEqual(["initialize"]));
    const process = spawned[0]!;

    process.emit("error", new Error("EIO"));

    await expect(starting).rejects.toThrow("EIO");
    expect(errors).toEqual([new Error("EIO")]);
    expect(exits).toEqual([]);
    expect(process.kill).toHaveBeenCalledOnce();
  });

  it("keeps same-tick handshake error then exit under failed-start ownership", async () => {
    const messages: RpcMessage[] = [];
    onClientMessage = (_process, message) => { messages.push(message); };
    const lane = await new CursorDriver().openLane(baseCtx());
    const errors: Error[] = [];
    const exits: unknown[] = [];
    lane.on("error", (error) => errors.push(error instanceof Error ? error : new Error(String(error))));
    lane.on("runtime_event", () => {});
    lane.on("exit", (exit) => exits.push(exit));
    const starting = lane.start({ text: "must not admit" });
    await vi.waitFor(() => expect(messages.map((message) => message.method)).toEqual(["initialize"]));
    const process = spawned[0]!;

    process.emit("error", new Error("EIO"));
    process.finish(17, null);

    await expect(starting).rejects.toThrow("EIO");
    expect(errors).toEqual([new Error("EIO")]);
    expect(exits).toEqual([]);
    expect(process.kill).not.toHaveBeenCalled();
  });

  it("keeps a bare handshake exit under failed-start ownership", async () => {
    const messages: RpcMessage[] = [];
    onClientMessage = (_process, message) => { messages.push(message); };
    const lane = await new CursorDriver().openLane(baseCtx());
    const errors: Error[] = [];
    const exits: unknown[] = [];
    lane.on("error", (error) => errors.push(error instanceof Error ? error : new Error(String(error))));
    lane.on("runtime_event", () => {});
    lane.on("exit", (exit) => exits.push(exit));
    const starting = lane.start({ text: "must not admit" });
    await vi.waitFor(() => expect(messages.map((message) => message.method)).toEqual(["initialize"]));
    const process = spawned[0]!;

    process.finish(17, null);

    await expect(starting).rejects.toThrow("Cursor ACP process exited");
    expect(errors).toEqual([]);
    expect(exits).toEqual([]);
    expect(process.kill).not.toHaveBeenCalled();
  });

  it("fails malformed JSON and reports an unexpected ACP process exit", async () => {
    installServer();
    const lane = await new CursorDriver().openLane(baseCtx());
    const errors: unknown[] = [];
    const exits: unknown[] = [];
    lane.on("error", (error) => errors.push(error));
    lane.on("exit", (exit) => exits.push(exit));
    lane.on("runtime_event", () => {});
    await lane.start({ text: "bad protocol" });
    spawned[0]!.stdout.write("{not-json}\n");
    expect(errors).toHaveLength(1);

    installServer();
    const crashed = await new CursorDriver().openLane(baseCtx());
    crashed.on("error", () => {});
    crashed.on("runtime_event", () => {});
    crashed.on("exit", (exit) => exits.push(exit));
    await crashed.start({ text: "crash" });
    spawned[1]!.finish(17, null);
    expect(exits).toContainEqual({ code: 17, signal: null, reason: "runtime_exit" });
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
    onClientMessage = (process, message) => {
      if (message.method === "initialize") {
        respond(process, message, {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true },
          authMethods: [{ id: "cursor_login" }],
        });
      } else if (message.method === "authenticate") {
        respond(process, message, {});
      } else if (message.method === "session/new") {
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
      } else if (message.method === "session/set_config_option") {
        const params = message.params as { value?: string } | undefined;
        respond(process, message, {
          configOptions: [{ id: "model", type: "select", currentValue: String(params?.value ?? ""), options: populatedOptions }],
        });
      }
    };
    const root = mkdtempSync(join(tmpdir(), "cursor-empty-retry-"));
    try {
      const opened = await createAgentDriverSdk({ host: createFakeAgentDriverHost() }).open({
        backend: "cursor",
        config: { model: { kind: "named", name: "gpt-5.6-sol" } },
        launch: { workingDirectory: root, instructions: { format: "markdown", content: "" }, launchId: "cursor-retry" },
      });
      if (!opened.ok) throw new Error(opened.error.message);
      try {
        expect(await opened.session.start({ id: "retry", kind: "user", text: "hi" })).toMatchObject({ status: "accepted" });
        expect(attempt).toBe(2);
      } finally {
        await opened.session.stop({ reason: "shutdown", forceAfterMs: 0 });
        await opened.session.closed;
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
