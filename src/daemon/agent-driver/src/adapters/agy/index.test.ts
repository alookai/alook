import { NativeExecutionReader, NativeSessionActivityReader } from "./execution.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdapterEvent, SpawnedProcessHandle } from "../../internal/adapter.js";
import { readEnvCaseInsensitive } from "../../internal/utils.js";
import {
  createFakeAcpProcess,
  failJsonRpc,
  respondJsonRpc,
  sendJsonRpc,
  type FakeAcpProcess,
} from "../../testing/acp-harness.js";
import { fakeLaunchContext } from "../../testing/adapter-fixture.js";
import { createFakeAgentDriverHost } from "../../testing/fake-host.js";
import { createAgentDriverSdk } from "../../sdk.js";
import { AgyAcpLane } from "./acp-lane.js";
import { AgyDriver } from "./index.js";

type Message = { id?: number; method?: string; params?: Record<string, unknown> };
beforeEach(() => {
  vi.spyOn(NativeExecutionReader.prototype, "checkpoint").mockResolvedValue({ index: -1, executionId: null, lastStepIndex: -1 });
  vi.spyOn(NativeExecutionReader.prototype, "terminal").mockResolvedValue({ outcome: "success" });
  vi.spyOn(NativeSessionActivityReader.prototype, "activity").mockResolvedValue("idle");
});

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture(options: {
  resume?: string;
  listedCwd?: string | null;
  confirm?: boolean;
  auth?: boolean;
  resumeError?: string;
  hasSessionDb?: boolean;
  version?: string;
  pollMs?: number;
  hangClose?: boolean;
  emptyCatalog?: boolean;
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), "agy-acp-"));
  roots.push(directory);
  let child!: FakeAcpProcess;
  const requests: Message[] = [];
  const prompts: Message[] = [];
  const model = { id: "model", type: "select", currentValue: "gemini-default", options: [
    { value: "gemini-default", name: "Default" }, { value: "gemini-flash", name: "Flash" },
  ] };
  const effort = { id: "thought_level", type: "select", currentValue: "low", options: [
    { value: "low", name: "Low" }, { value: "high", name: "High" },
  ] };
  const session = options.emptyCatalog
    ? {
        sessionId: options.resume ?? "orphan-empty",
        modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
        configOptions: [{
          id: "mode",
          name: "Mode",
          category: "mode",
          type: "select",
          currentValue: "default",
          options: [{ value: "default", name: "Default" }],
        }],
      }
    : {
        sessionId: options.resume ?? "native",
        configOptions: [model, effort],
        models: {
          currentModelId: "gemini-default-low",
          availableModels: [{ modelId: "gemini-flash-high" }, { modelId: "gemini-flash-low" }],
        },
      };
  const respond = (request: Message, result: unknown) => respondJsonRpc(child, request, result);
  const fail = (request: Message, code: number, message: string) => failJsonRpc(child, request, message, { code });
  const update = (value: object, sessionId = session.sessionId) => sendJsonRpc(child, {
    method: "session/update", params: { sessionId, update: value },
  });
  child = createFakeAcpProcess({
    kill: vi.fn(() => { child.finish(0, null); return true; }),
    onMessage: (_proc, raw) => {
      const message = raw as Message;
      requests.push(message);
      switch (message.method) {
        case "initialize": respond(message, { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: options.version ?? "1.5.17" },
          agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, list: {}, close: {} } } }); break;
        case "session/new":
        case "session/resume":
          if (options.auth) fail(message, -32000, "Authentication required");
          else if (message.method === "session/resume" && options.resumeError) fail(message, -32603, options.resumeError);
          else respond(message, session);
          break;
        case "session/list": fail(message, -32603, "unexpected session/list during agy resume"); break;
        case "session/set_config_option": {
          const option = message.params?.configId === "model" ? model : effort;
          option.currentValue = String(message.params?.value);
          respond(message, { configOptions: [model, effort] });
          if (options.confirm !== false) update({ sessionUpdate: "config_option_update", configOptions: [model, effort] });
          break;
        }
        case "session/prompt": prompts.push(message); break;
        case "session/cancel": break;
        case "session/close": if (!options.hangClose) respond(message, {}); break;
        default: if (message.id !== undefined) respond(message, {});
      }
    },
  });
  const process = child as unknown as SpawnedProcessHandle;
  const ctx = fakeLaunchContext("agy", directory, {
    standingPrompt: "standing instructions", prompt: "first",
    config: { runtimeConfig: { model: { kind: "default" } } },
  });
  const readSessionWorkspaces = options.listedCwd === null
    ? async () => null
    : async () => [options.listedCwd ?? directory];
  const hasSessionDatabase = () => options.hasSessionDb ?? false;
  const lane = new AgyAcpLane(
    { spawn: async () => ({ process, stateHome: directory }) },
    ctx,
    {
      handshakeTimeoutMs: 100,
      activityPollMs: options.pollMs,
      readSessionWorkspaces,
      hasSessionDatabase,
    },
  );
  const events: AdapterEvent[] = [];
  lane.on("runtime_event", (event) => events.push(event));
  return { directory, child, process, requests, prompts, respond, fail, update, ctx, lane, events };
}
type AgyFixture = ReturnType<typeof fixture>;

function createAgyLane(
  f: AgyFixture,
  options: ConstructorParameters<typeof AgyAcpLane>[2] = {},
  ctxOverrides?: Partial<AgyFixture["ctx"]>,
) {
  const lane = new AgyAcpLane(
    { spawn: async () => ({ process: f.process, stateHome: f.directory }) },
    ctxOverrides ? { ...f.ctx, ...ctxOverrides } : f.ctx,
    options,
  );
  const events: AdapterEvent[] = [];
  lane.on("runtime_event", (event) => events.push(event));
  return { lane, events };
}

async function openPublicAgySession(
  fixtures: AgyFixture | AgyFixture[],
  options: {
    launchId: string;
    workingDirectory?: string;
    instructions?: string;
    model?: { kind: "default" } | { kind: "named"; name: string };
    reasoningEffort?: "low" | "medium" | "high" | "xhigh";
    resumeSessionId?: string;
    host?: ReturnType<typeof createFakeAgentDriverHost>;
    collect?: boolean;
  },
) {
  const list = Array.isArray(fixtures) ? fixtures : [fixtures];
  const workingDirectory = options.workingDirectory ?? list[0]!.directory;
  const spawnSpy = vi.spyOn(AgyDriver.prototype, "spawn");
  spawnSpy.mockReset();
  if (list.length === 1) {
    spawnSpy.mockResolvedValue({
      process: list[0]!.process,
      stateHome: workingDirectory,
      appDataDir: "antigravity-cli",
    });
  } else {
    for (const item of list) {
      spawnSpy.mockResolvedValueOnce({
        process: item.process,
        stateHome: workingDirectory,
        appDataDir: "antigravity-cli",
      });
    }
  }
  const host = options.host ?? createFakeAgentDriverHost();
  const opened = await createAgentDriverSdk({ host }).open({
    backend: "agy",
    config: {
      model: options.model ?? { kind: "default" },
      ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
    },
    launch: {
      workingDirectory,
      instructions: { format: "markdown", content: options.instructions ?? "standing" },
      launchId: options.launchId,
      ...(options.resumeSessionId ? { resumeSessionId: options.resumeSessionId } : {}),
    },
  });
  if (!opened.ok) throw new Error(opened.error.message);
  const session = opened.session;
  type SessionEvent = typeof session.events extends AsyncIterable<infer E> ? E : never;
  const events: SessionEvent[] = [];
  const collecting = options.collect === false
    ? Promise.resolve()
    : (async () => { for await (const event of session.events) events.push(event); })();
  const close = async () => {
    await session.stop({ reason: "shutdown", forceAfterMs: 0 });
    await session.closed;
    await collecting;
  };
  return { session, host, spawnSpy, events, close };
}

const endings = (events: AdapterEvent[]) => events.filter((event) => event.kind === "turn_end");

describe("Antigravity CLI native ACP", () => {
  it("resumes the same physical directory through a symlink without allowing a different directory", async () => {
    const f = fixture({ resume: "saved" });
    const alias = join(f.directory, "alias");
    symlinkSync(f.directory, alias, "junction");
    const lane = new AgyAcpLane(
      { spawn: async () => ({ process: f.process, stateHome: f.directory }) },
      { ...f.ctx, workingDirectory: alias },
      { readSessionWorkspaces: async () => [f.directory] },
    );
    try {
      expect(await lane.start({ text: "resumed", sessionId: "saved" })).toMatchObject({ ok: true });
      expect(f.requests.filter(request => request.method === "session/resume")).toHaveLength(1);
      expect(f.requests.some(request => request.method === "session/list")).toBe(false);
    } finally { await lane.stop(); }
  });

  it.each([
    {
      version: "1.5.1",
      usage: { inputTokens: 25, outputTokens: 5, cachedReadTokens: 4, thoughtTokens: 3, totalTokens: 33 },
    },
    {
      version: "1.5.8",
      usage: {
        inputTokens: 25,
        outputTokens: 5,
        cachedReadTokens: 4,
        cachedWriteTokens: null,
        thoughtTokens: 3,
        totalTokens: 33,
      },
    },
    {
      version: "1.5.9",
      usage: { inputTokens: 21, outputTokens: 8, cachedReadTokens: 4, thoughtTokens: 3, totalTokens: 33 },
    },
    {
      version: "1.5.18",
      usage: { inputTokens: 21, outputTokens: 8, cachedReadTokens: 4, cachedWriteTokens: null, thoughtTokens: 3 },
    },
    {
      version: "2.0.0",
      usage: { inputTokens: 21, outputTokens: 8, cachedReadTokens: 4, thoughtTokens: 3, totalTokens: 33 },
    },
  ])("normalizes payload-driven usage profile regardless of CLI version ($version)", async ({ version, usage }) => {
    const f = fixture({ version });
    try {
      await f.lane.start({ text: "first" });
      expect(f.requests.find((request) => request.method === "initialize")?.params?.clientInfo).toMatchObject({
        name: "alook-agent-driver",
        title: "Alook",
        version: expect.stringMatching(/^\d+\.\d+/),
      });
      await f.respond(f.prompts[0]!, { stopReason: "end_turn", usage });
      expect(
        f.events.filter(event => event.kind === "telemetry" && event.name === "token_usage"),
      ).toMatchObject([{ usage: { input: 21, output: 8, cache: 4, cacheRead: 4, cacheWrite: 0 } }]);
      expect(f.events).toContainEqual({
        kind: "telemetry",
        name: "token_usage_status",
        source: "agy.acp",
        status: "available",
      });
      expect(endings(f.events)).toMatchObject([{ outcome: "success" }]);
    } finally { await f.lane.stop(); }
  });

  it.each(["1.4.0", "1.4.12", "1.5.0", "future"])("rejects unsupported older or unparseable version (%s) during handshake", async (version) => {
    const f = fixture({ version });
    try {
      expect(await f.lane.start({ text: "first" })).toMatchObject({
        ok: false,
        reason: "incompatible_configuration",
        error: expect.stringContaining(">= 1.5.1"),
      });
      expect(f.prompts).toHaveLength(0);
    } finally { await f.lane.stop(); }
  });

  it("emits available token_usage on major-bump (2.0.0) including zero uncached input and nullable optional fields, and reports unavailable only when usage is absent or invalid", async () => {
    const f = fixture({ version: "2.0.0" });
    try {
      await f.lane.start({ text: "first" });
      sendJsonRpc(f.child, {
        method: "session/update",
        params: { sessionId: "native", update: { sessionUpdate: "usage_update", used: 42_500, size: 1_000_000 } },
      });
      await f.respond(f.prompts[0]!, {
        stopReason: "end_turn",
        usage: {
          inputTokens: 0,
          outputTokens: 12,
          cachedReadTokens: 5_000,
          cachedWriteTokens: null,
          thoughtTokens: null,
          totalTokens: 5_012,
        },
      });
      expect(f.events.filter(event => event.kind === "telemetry" && event.name === "token_usage")).toMatchObject([
        { usage: { input: 0, output: 12, cache: 5_000, cacheRead: 5_000, cacheWrite: 0 } },
      ]);
      expect(f.events).toContainEqual({
        kind: "telemetry",
        name: "token_usage_status",
        source: "agy.acp",
        status: "available",
      });
      expect(f.events).toContainEqual({
        kind: "telemetry",
        name: "context_usage",
        source: "agy.acp",
        used: 42_500,
        limit: 1_000_000,
      });

      await f.lane.send({ text: "second", mode: "idle" });
      await f.respond(f.prompts[1]!, { stopReason: "end_turn", usage: {} });
      expect(f.events.filter(event => event.kind === "telemetry" && event.name === "token_usage")).toHaveLength(1);
      expect(f.events).toContainEqual({
        kind: "telemetry",
        name: "token_usage_status",
        source: "agy.acp",
        status: "unavailable",
      });
      expect(endings(f.events)).toMatchObject([{ outcome: "success" }, { outcome: "success" }]);
    } finally { await f.lane.stop(); }
  });

  it("approves same-session permission requests via allow_once during active prompts and background continuations, while cancelling foreign sessions", async () => {
    const f = fixture();
    try {
      await f.lane.start({ text: "first" });
      sendJsonRpc(f.child, {
        id: "perm-1",
        method: "session/request_permission",
        params: {
          sessionId: "native",
          options: [
            { optionId: "deny", kind: "reject_once" },
            { optionId: "allow", kind: "allow_once" },
          ],
        },
      });
      await vi.waitFor(() => expect(f.requests).toContainEqual({
        jsonrpc: "2.0",
        id: "perm-1",
        result: { outcome: { outcome: "selected", optionId: "allow" } },
      }));

      await f.respond(f.prompts[0]!, { stopReason: "end_turn" });
      await vi.waitFor(() => expect(endings(f.events)).toHaveLength(1));

      sendJsonRpc(f.child, {
        id: "perm-bg",
        method: "session/request_permission",
        params: {
          sessionId: "native",
          options: [
            { optionId: "allow", kind: "allow_once" },
            { optionId: "deny", kind: "reject_once" },
          ],
        },
      });
      await vi.waitFor(() => expect(f.requests).toContainEqual({
        jsonrpc: "2.0",
        id: "perm-bg",
        result: { outcome: { outcome: "selected", optionId: "allow" } },
      }));

      sendJsonRpc(f.child, {
        id: "perm-foreign",
        method: "session/request_permission",
        params: {
          sessionId: "other-session",
          options: [{ optionId: "allow", kind: "allow_once" }],
        },
      });
      await vi.waitFor(() => expect(f.requests).toContainEqual({
        jsonrpc: "2.0",
        id: "perm-foreign",
        result: { outcome: { outcome: "cancelled" } },
      }));
    } finally { await f.lane.stop(); }
  });

  it.skipIf(process.platform === "win32")("spawns agy acp with AGY_CLI_DISABLE_AUTO_UPDATE=true and without --dangerously-skip-permissions", async () => {
    const root = mkdtempSync(join(tmpdir(), "agy-spawn-check-"));
    roots.push(root);
    const cmd = join(root, "agy");
    const out = join(root, "spawn-meta.json");
    writeFileSync(cmd, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify({ argv: process.argv.slice(2), disableAutoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE }));\n`, { mode: 0o755 });
    const ctx = fakeLaunchContext("agy", root, {
      config: { runtimeConfig: { model: { kind: "default" }, command: cmd } },
    });
    const spawned = await new AgyDriver().spawn(ctx);
    await new Promise<void>((resolve) => spawned.process.on("exit", () => resolve()));
    const meta = JSON.parse(readFileSync(out, "utf8")) as { argv: string[]; disableAutoUpdate: string };
    expect(meta.argv).not.toContain("--dangerously-skip-permissions");
    expect(meta.argv).toContain("acp");
    expect(meta.argv).toContain("--process-per-session");
    expect(meta.argv).toContain("--gemini-dir");
    expect(meta.disableAutoUpdate).toBe("true");
  });

  it.each(["failed", "unreadable"])("does not convert native end_turn and positive usage into success: %s", async (mode) => {
    const f = fixture();
    if (mode === "failed") vi.mocked(NativeExecutionReader.prototype.terminal).mockResolvedValue({ outcome: "failed" });
    else vi.mocked(NativeExecutionReader.prototype.terminal).mockRejectedValue(new Error("private database detail"));
    try {
      await f.lane.start({ text: "first" });
      await f.respond(f.prompts[0]!, { stopReason: "end_turn", usage: { inputTokens: 25, outputTokens: 5 } });
      expect(endings(f.events)).toMatchObject([{ outcome: "failed", stopReason: "failed" }]);
      expect(JSON.stringify(f.events)).not.toContain("private database detail");
    } finally { await f.lane.stop(); }
  });

  it("prioritizes verificationError -> nativeError -> ACP error -> generic fallback and scrubs sensitive text downstream", async () => {
    const f1 = fixture();
    vi.mocked(NativeExecutionReader.prototype.terminal).mockResolvedValue({
      outcome: "failed",
      errorMessage: "transport error (NotFound, HTTP 404): Requested entity was not found.",
    });
    try {
      await f1.lane.start({ text: "first" });
      await f1.respond(f1.prompts[0]!, { stopReason: "end_turn" });
      await vi.waitFor(() => expect(endings(f1.events)).toHaveLength(1));
      expect(f1.events.filter(event => event.kind === "error")).toEqual([{
        kind: "error",
        code: "agy.prompt_failed",
        message: "transport error (NotFound, HTTP 404): Requested entity was not found.",
      }]);
    } finally { await f1.lane.stop(); }

    const f2 = fixture();
    vi.mocked(NativeExecutionReader.prototype.terminal).mockResolvedValue({ outcome: "failed" });
    try {
      await f2.lane.start({ text: "first" });
      f2.fail(f2.prompts[0]!, -32001, "ACP rate limit exceeded");
      await vi.waitFor(() => expect(endings(f2.events)).toHaveLength(1));
      expect(f2.events.filter(event => event.kind === "error")).toEqual([{
        kind: "error",
        code: "agy.rate_limited",
        message: "ACP rate limit exceeded",
      }]);
    } finally { await f2.lane.stop(); }

    const f2Auth = fixture();
    vi.mocked(NativeExecutionReader.prototype.terminal).mockResolvedValue({ outcome: "failed" });
    try {
      await f2Auth.lane.start({ text: "first" });
      f2Auth.fail(f2Auth.prompts[0]!, -32001, "HTTP 401 unauthorized");
      await vi.waitFor(() => expect(endings(f2Auth.events)).toHaveLength(1));
      expect(f2Auth.events.filter(event => event.kind === "error")).toEqual([{
        kind: "error",
        code: "agy.unauthorized",
        message: "HTTP 401 unauthorized",
      }]);
    } finally { await f2Auth.lane.stop(); }

    const f3 = fixture();
    vi.mocked(NativeExecutionReader.prototype.terminal).mockResolvedValue({ outcome: "failed" });
    try {
      await f3.lane.start({ text: "first" });
      await f3.respond(f3.prompts[0]!, { stopReason: "end_turn" });
      await vi.waitFor(() => expect(endings(f3.events)).toHaveLength(1));
      expect(f3.events.filter(event => event.kind === "error")).toEqual([{
        kind: "error",
        code: "agy.prompt_failed",
        message: "Antigravity CLI native executor failed",
      }]);
    } finally { await f3.lane.stop(); }

    const f4 = fixture();
    vi.mocked(NativeExecutionReader.prototype.terminal).mockResolvedValue({
      outcome: "failed",
      errorMessage: "transport error (HTTP 404) Bearer sk-secret-token at /Users/alice/private.txt",
    });
    const { session, events: sessionEvents, close } = await openPublicAgySession(f4, { launchId: "scrub" });
    try {
      await session.start({ id: "first", kind: "user", text: "first" });
      await f4.respond(f4.prompts[0]!, { stopReason: "end_turn" });
      await vi.waitFor(() => expect(sessionEvents.some(event => event.type === "turn_completed")).toBe(true));
      const completed = sessionEvents.find(event => event.type === "turn_completed");
      expect(completed?.result.outcome).toBe("failed");
      if (completed?.result.outcome !== "failed") throw new Error("expected failed turn");
      expect(completed.result.error.code).toBe("agy.prompt_failed");
      expect(completed.result.error.message).toContain("HTTP 404");
      expect(completed.result.error.message).not.toContain("sk-secret-token");
      expect(completed.result.error.message).not.toContain("/Users/alice/private.txt");
    } finally {
      await close();
    }
  });

  it("fences a pending terminal read after stop and refuses late steering without accepting it", async () => {
    const f = fixture();
    let release!: (terminal: { outcome: "success" }) => void;
    vi.mocked(NativeExecutionReader.prototype.terminal).mockImplementation(() => new Promise(resolve => { release = resolve; }));
    await f.lane.start({ text: "first" });
    await f.respond(f.prompts[0]!, { stopReason: "end_turn" });
    expect(await f.lane.send({ text: "late", mode: "busy" })).toMatchObject({ ok: false, reason: "runtime_busy" });
    expect(f.prompts).toHaveLength(1);
    let stopped = false;
    const stopping = f.lane.stop({ forceAfterMs: 0 }).then(() => { stopped = true; });
    await Promise.resolve();
    expect(stopped).toBe(false);
    release({ outcome: "success" });
    await stopping;
    await Promise.resolve();
    expect(endings(f.events)).toHaveLength(0);
  });

  it("cleans up a start whose native execution checkpoint cannot be read", async () => {
    const f = fixture();
    vi.mocked(NativeExecutionReader.prototype.checkpoint).mockRejectedValue(new Error("private"));
    expect(await f.lane.start({ text: "first" })).toMatchObject({ ok: false, reason: "incompatible_configuration" });
    expect(f.prompts).toHaveLength(0);
    expect(f.child.kill).toHaveBeenCalledOnce();
  });

  it("preserves a late public SDK command once while native terminal verification is pending", async () => {
    const f = fixture();
    let release!: (terminal: { outcome: "success" }) => void;
    vi.mocked(NativeExecutionReader.prototype.terminal).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const { session, host, events, close } = await openPublicAgySession(f, { launchId: "boundary" });
    try {
      await session.start({ id: "first", kind: "user", text: "first" });
      await f.respond(f.prompts[0]!, { stopReason: "end_turn" });
      expect(await session.send({ id: "late", kind: "user", text: "late" })).toMatchObject({ status: "queued" });
      expect(f.prompts).toHaveLength(1);
      release({ outcome: "success" });
      await vi.waitFor(() => expect(f.prompts).toHaveLength(2));
      expect(f.prompts[1]!.params?.prompt).toEqual([{ type: "text", text: "late" }]);
      await f.respond(f.prompts[1]!, { stopReason: "end_turn" });
      await vi.waitFor(() => expect(events.filter(event => event.type === "turn_completed")).toHaveLength(2));
      expect(f.prompts).toHaveLength(2);
      expect(session.snapshot().state).toBe("idle");
    } finally { await close(); }
    expect(host.releases).toHaveLength(1);
  });

  it.each(["original-first", "steer-first"])("keeps one root until all native prompt responses settle: %s", async (order) => {
    const f = fixture();
    try {
      const first = await f.lane.start({ text: "first" });
      expect(first).toMatchObject({ ok: true, acceptedAs: "prompt" });
      const second = await f.lane.send({ text: "second", mode: "busy" });
      expect(second).toMatchObject({ ok: true, acceptedAs: "steer" });
      expect(f.prompts).toHaveLength(2);
      const ordered = order === "original-first" ? f.prompts : [...f.prompts].reverse();
      await f.respond(ordered[0]!, { stopReason: "end_turn" });
      expect(endings(f.events)).toHaveLength(0);
      f.update({ sessionUpdate: "tool_call", toolCallId: "tool", name: "run_command", title: "Run command", status: "in_progress", rawInput: { CommandLine: "echo hi" } });
      f.update({ sessionUpdate: "tool_call_update", toolCallId: "tool", title: "Run command", status: "completed" });
      f.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "second reply" } });
      await f.respond(ordered[1]!, { stopReason: "end_turn" });
      expect(endings(f.events)).toEqual([{ kind: "turn_end", sessionId: "native", turnOwner: first.ok ? first.receipt : "", outcome: "success", stopReason: "end_turn" }]);
      await f.respond(ordered[1]!, { stopReason: "cancelled" });
      expect(endings(f.events)).toHaveLength(1);
      expect(f.events.filter((event) => event.kind === "tool_call")).toMatchObject([{ name: "run_command" }]);
      expect(f.events.filter((event) => event.kind === "tool_output")).toMatchObject([{ name: "run_command", outcome: "success" }]);
    } finally { await f.lane.stop({ forceAfterMs: 0 }); }
  });

  it.each(["original-first", "refusal-first"])("returns only a refused steer without changing root success: %s", async (order) => {
    const f = fixture();
    try {
      await f.lane.start({ text: "first" });
      const inputs = [{ commandId: "notice", attemptId: "attempt" }];
      await f.lane.send({ text: "notice", mode: "busy", inputs });
      if (order === "original-first") await f.respond(f.prompts[0]!, { stopReason: "end_turn" });
      await f.fail(f.prompts[1]!, -32602, "invalid params");
      if (order === "refusal-first") {
        expect(endings(f.events)).toHaveLength(0);
        await f.respond(f.prompts[0]!, { stopReason: "end_turn" });
      }
      expect(f.events).toContainEqual({
        kind: "input_returned",
        inputs,
        evidence: "explicitly_rejected",
        reason: "agy.rpc.-32602",
        retryable: true,
      });
      expect(endings(f.events)).toMatchObject([{ outcome: "success" }]);
    } finally { await f.lane.stop(); }
  });

  it(
    "returns steered RPC errors as retryable input_returned without poisoning root success after the earlier response",
    async () => {
    const f = fixture();
    try {
      await f.lane.start({ text: "first" });
      const inputs = [{ commandId: "notice", attemptId: "attempt-2" }];
      await f.lane.send({ text: "notice", mode: "busy", inputs });
      await f.respond(f.prompts[0]!, { stopReason: "end_turn" });
      await f.fail(f.prompts[1]!, -32603, "worker failed");
      expect(f.events).toContainEqual({
        kind: "input_returned",
        inputs,
        evidence: "explicitly_rejected",
        reason: "agy.rpc.-32603",
        retryable: true,
      });
      expect(endings(f.events)).toMatchObject([{ outcome: "success" }]);
    } finally { await f.lane.stop(); }
  });

  it(
    "returns steered RPC errors while original is pending without poisoning root, while missing-result still fails",
    async () => {
    const f = fixture();
    try {
      await f.lane.start({ text: "first" });
      const inputs = [{ commandId: "second", attemptId: "attempt-3" }];
      await f.lane.send({ text: "second", mode: "busy", inputs });
      await f.fail(f.prompts[1]!, -32603, "worker failed");
      expect(endings(f.events)).toHaveLength(0);
      expect(f.events).toContainEqual({
        kind: "input_returned",
        inputs,
        evidence: "explicitly_rejected",
        reason: "agy.rpc.-32603",
        retryable: true,
      });
      await f.respond(f.prompts[0]!, { stopReason: "end_turn" });
      expect(endings(f.events)).toMatchObject([{ outcome: "success" }]);
    } finally { await f.lane.stop(); }

    const fMissing = fixture();
    try {
      await fMissing.lane.start({ text: "first" });
      await fMissing.lane.send({ text: "second", mode: "busy" });
      fMissing.child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: fMissing.prompts[1]!.id }) + "\n");
      expect(endings(fMissing.events)).toHaveLength(0);
      expect(fMissing.events.some((event) => event.kind === "input_returned")).toBe(false);
      await fMissing.respond(fMissing.prompts[0]!, { stopReason: "end_turn" });
      expect(endings(fMissing.events)).toMatchObject([{ outcome: "failed" }]);
    } finally { await fMissing.lane.stop(); }
  });

  it("keeps an earlier worker failure even if the latest prompt responds successfully", async () => {
    const f = fixture();
    try {
      await f.lane.start({ text: "first" });
      await f.lane.send({ text: "second", mode: "busy" });
      await f.fail(f.prompts[0]!, -32603, "worker failed");
      await f.respond(f.prompts[1]!, { stopReason: "end_turn" });
      expect(endings(f.events)).toMatchObject([{ outcome: "failed" }]);
    } finally { await f.lane.stop(); }
  });

  it("correlates native user input and ignores foreign-session updates", async () => {
    const f = fixture();
    try {
      const inputs = [{ commandId: "notice", attemptId: "attempt" }];
      await f.lane.start({ text: "first" });
      await f.lane.send({ text: "notice", mode: "busy", inputs });
      f.update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "notice" } }, "child");
      f.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "foreign" } }, "child");
      expect(f.events.some((event) => event.kind === "input_observed")).toBe(false);
      f.update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "notice" } });
      expect(f.events).toContainEqual({ kind: "input_observed", inputs, evidence: "user_message" });
    } finally { await f.lane.stop(); }
  });

  it.each(["confirmed", "failed", "default"] as const)("publishes only post-setup model evidence for %s", async outcome => {
    const f = fixture({ confirm: false });
    const { session } = await openPublicAgySession(f, {
      launchId: "setup",
      instructions: "",
      model: outcome === "default" ? { kind: "default" } : { kind: "named", name: "gemini-flash" },
      collect: false,
    });
    const snapshots: Array<string | undefined> = [];
    const collecting = (async () => {
      for await (const event of session.events) if (event.type === "model_observed") snapshots.push(session.snapshot().observedModel?.model);
    })();
    try {
      const start = session.start({ id: "first", kind: "user", text: "first" });
      if (outcome !== "default") {
        await vi.waitFor(() => expect(f.requests.some(r => r.method === "session/set_config_option")).toBe(true));
        const before = session.snapshot().observedModel;
        f.update({ sessionUpdate: "current_model_update", modelId: "initial" });
        if (outcome === "failed") {
          f.child.finish(1);
          await start.catch(() => undefined);
          expect(session.snapshot().observedModel).toBeUndefined();
          expect(f.prompts).toHaveLength(0);
          expect(snapshots).toEqual([]);
          return;
        }
        f.update({ sessionUpdate: "config_option_update", configOptions: [{ id: "model", currentValue: "gemini-flash" }] });
        expect(before).toBeUndefined();
      }
      await start;
      const expected = outcome === "default" ? "gemini-default" : "gemini-flash";
      expect(session.snapshot().observedModel?.model).toBe(expected);
      await vi.waitFor(() => expect(snapshots).toContain(expected));
      expect(snapshots.filter(model => model !== expected)).toEqual([]);
      f.update({ sessionUpdate: "current_model_update", modelId: "fallback" });
      await vi.waitFor(() => expect(session.snapshot().observedModel?.model).toBe("fallback"));
    } finally {
      await session.stop({ reason: "shutdown", forceAfterMs: 0 });
      await collecting;
    }
  });

  it("uses native model and thought-level selectors, including an existing legacy model id", async () => {
    const f = fixture();
    const lane = new AgyAcpLane({ spawn: async () => ({ process: f.process }) }, {
      ...f.ctx, config: { runtimeConfig: { model: { kind: "named", name: "gemini-flash-high" }, reasoningEffort: "low" } },
    }, { handshakeTimeoutMs: 100 });
    try {
      expect(await lane.start({ text: "first" })).toMatchObject({ ok: true });
      expect(f.requests.filter((message) => message.method === "session/set_config_option").map((message) => message.params)).toEqual([
        { sessionId: "native", configId: "model", value: "gemini-flash" },
        { sessionId: "native", configId: "thought_level", value: "low" },
      ]);
      expect(f.prompts[0]?.params?.prompt).toEqual([{ type: "text", text: "first" }]);
      expect(f.requests.find((message) => message.method === "session/new")?.params?._meta).toBeUndefined();
    } finally { await lane.stop(); }
  });

  it("refuses a configuration with no matching native notification before sending a prompt", async () => {
    const f = fixture({ confirm: false });
    const lane = new AgyAcpLane({ spawn: async () => ({ process: f.process }) }, {
      ...f.ctx, config: { runtimeConfig: { model: { kind: "named", name: "gemini-flash" } } },
    }, { handshakeTimeoutMs: 20 });
    const keepAlive = setTimeout(() => {}, 1000);
    try {
      expect(await lane.start({ text: "first" })).toMatchObject({ ok: false, reason: "incompatible_configuration" });
      expect(f.prompts).toHaveLength(0);
      expect(f.child.kill).toHaveBeenCalled();
    } finally { clearTimeout(keepAlive); await lane.stop(); }
  });

  it("verifies the saved directory locally and uses native resume without session/list, replay, or systemPrompt append", async () => {
    const f = fixture({ resume: "saved" });
    try {
      expect(await f.lane.start({ text: "continue", sessionId: "saved" })).toMatchObject({ ok: true });
      expect(f.requests.map((message) => message.method)).toEqual(["initialize", "session/resume", "session/prompt"]);
      expect(f.requests.find((message) => message.method === "session/resume")?.params?._meta).toBeUndefined();
    } finally { await f.lane.stop(); }
  });

  it("resumes directly without session/list when conversation_summaries has no entry", async () => {
    const f = fixture({ resume: "saved", listedCwd: null });
    try {
      expect(await f.lane.start({ text: "continue", sessionId: "saved" })).toMatchObject({ ok: true });
      expect(f.requests.map((message) => message.method)).toEqual(["initialize", "session/resume", "session/prompt"]);
    } finally { await f.lane.stop(); }
  });

  it("rejects a saved directory mismatch without loading or replacing the session", async () => {
    const f = fixture({ resume: "saved", listedCwd: "/different" });
    try {
      expect(await f.lane.start({ text: "continue", sessionId: "saved" })).toMatchObject({ ok: false, reason: "reset_required" });
      expect(f.requests.some((message) => message.method === "session/resume" || message.method === "session/new" || message.method === "session/list")).toBe(false);
    } finally { await f.lane.stop(); }
  });

  it("maps agy Failed to read session to reset_required only when the session db is absent", async () => {
    const missing = fixture({
      resume: "missing-id",
      listedCwd: null,
      resumeError: "Failed to read session missing-id; retry, or load it with session/load",
      hasSessionDb: false,
    });
    try {
      expect(await missing.lane.start({ text: "continue", sessionId: "missing-id" })).toMatchObject({ ok: false, reason: "reset_required" });
      expect(missing.requests.some((message) => message.method === "session/list")).toBe(false);
    } finally { await missing.lane.stop(); }

    const transient = fixture({
      resume: "existing-id",
      listedCwd: null,
      resumeError: "Failed to read session existing-id; retry, or load it with session/load",
      hasSessionDb: true,
    });
    try {
      await expect(transient.lane.start({ text: "continue", sessionId: "existing-id" })).rejects.toThrow("Failed to read session existing-id");
      expect(transient.requests.some((message) => message.method === "session/list")).toBe(false);
    } finally { await transient.lane.stop(); }
  });

  it.each(["original", "latest", "both"])("settles one loop usage from %s response and resets at the next turn", async (position) => {
    const f = fixture();
    const usage = { inputTokens: 42, outputTokens: 16, cachedReadTokens: 8, cachedWriteTokens: 0, thoughtTokens: 6, totalTokens: 66 };
    try {
      await f.lane.start({ text: "first" });
      await f.lane.send({ text: "second", mode: "busy" });
      await f.respond(f.prompts[0]!, { stopReason: "end_turn", ...(position !== "latest" ? { usage } : {}) });
      expect(f.events.some((event) => event.kind === "telemetry" && event.name === "token_usage")).toBe(false);
      await f.respond(f.prompts[1]!, { stopReason: "end_turn", ...(position !== "original" ? { usage } : {}) });
      await f.respond(f.prompts[0]!, { stopReason: "end_turn", usage });
      await f.lane.send({ text: "idle", mode: "idle" });
      await f.respond(f.prompts[2]!, { stopReason: "end_turn", usage: { inputTokens: 21, outputTokens: 8, cachedReadTokens: 4, cachedWriteTokens: 0, thoughtTokens: 3 } });
      const samples = f.events.filter((event) => event.kind === "telemetry" && event.name === "token_usage");
      expect(samples).toMatchObject([{ usage: { input: 42, output: 16, cache: 8 } }, { usage: { input: 21, output: 8, cache: 4 } }]);
      const identities = samples.map((event) => event.kind === "telemetry" && event.name === "token_usage" ? event.identity : undefined);
      expect(identities[0]?.source).toBe(identities[1]?.source);
      expect(identities[0]?.index).not.toBe(identities[1]?.index);
    } finally { await f.lane.stop(); }
  });

  it("reports missing counts as unknown instead of zero", async () => {
    const f = fixture();
    try {
      await f.lane.start({ text: "first" });
      await f.respond(f.prompts[0]!, { stopReason: "end_turn", usage: { inputTokens: -1, outputTokens: 5, thoughtTokens: 2 } });
      expect(f.events).toContainEqual(expect.objectContaining({ kind: "telemetry", name: "token_usage", usage: { input: null, output: 5, cache: null } }));
    } finally { await f.lane.stop(); }
  });

  it("returns a sign-in error and cleans startup without issuing an inference", async () => {
    const f = fixture({ auth: true });
    try {
      expect(await f.lane.start({ text: "first" })).toMatchObject({ ok: false, reason: "authentication" });
      expect(f.prompts).toHaveLength(0);
      expect(f.child.kill).toHaveBeenCalledTimes(1);
    } finally { await f.lane.stop(); }
  });

  it("cancels an active loop on the native session without opening a new process", async () => {
    const f = fixture();
    try {
      await f.lane.start({ text: "first" });
      await f.lane.send({ text: "second", mode: "busy" });
      expect(await f.lane.interrupt({ requestId: "cancel", reason: "user" })).toBe(true);
      expect(f.requests.at(-1)).toMatchObject({ method: "session/cancel", params: { sessionId: "native" } });
      for (const prompt of f.prompts) await f.respond(prompt, { stopReason: "cancelled" });
      expect(endings(f.events)).toMatchObject([{ outcome: "interrupted", pendingContent: "discard" }]);
      expect(await f.lane.interrupt({ requestId: "idle", reason: "user" })).toBe(false);
    } finally { await f.lane.stop(); }
  });

  it("keeps late non-daemon tools alive across roots and emits their result only as session activity", async () => {
    vi.mocked(NativeSessionActivityReader.prototype.activity).mockResolvedValue("idle");
    const f = fixture();
    try {
      await f.lane.start({ text: "first" });
      f.update({ sessionUpdate: "tool_call", toolCallId: "background", title: "run_command", status: "in_progress", rawInput: { WaitMsBeforeAsync: 5000 } });
      await f.respond(f.prompts[0]!, { stopReason: "end_turn" });
      await vi.waitFor(() => expect(endings(f.events)).toHaveLength(1));
      expect(f.events.filter(event => event.kind === "session_activity").at(-1)).toMatchObject({ observation: { status: "running" } });
      await f.lane.send({ text: "second", mode: "idle" });
      const offset = f.events.length;
      f.update({ sessionUpdate: "tool_call_update", toolCallId: "background", status: "completed", content: [{ type: "text", text: "OLD_RESULT" }] });
      f.update({ sessionUpdate: "tool_call_update", toolCallId: "background", status: "completed" });
      f.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "AMBIGUOUS_REPLY" } });
      expect(f.events.slice(offset).filter(event => event.kind === "tool_output")).toEqual([
        expect.objectContaining({ callId: "background", attribution: { scope: "session" }, output: [{ type: "text", text: "OLD_RESULT" }] }),
      ]);
      expect(f.events.at(-1)).toMatchObject({ kind: "assistant_message_delta", text: "AMBIGUOUS_REPLY", attribution: { scope: "session" } });
      await f.respond(f.prompts[1]!, { stopReason: "end_turn" });
      await vi.waitFor(() => expect(endings(f.events)).toHaveLength(2));
      expect(f.events.filter(event => event.kind === "session_activity").at(-1)).toMatchObject({ observation: { status: "idle" } });
    } finally { await f.lane.stop(); }
  });

  it("does not stick session_activity on running for IsDaemon support processes while still attributing late exit output", async () => {
    const read = vi.mocked(NativeSessionActivityReader.prototype.activity);
    read.mockResolvedValue("idle");
    const f = fixture({ pollMs: 5 });
    try {
      await f.lane.start({ text: "start preview server" });
      f.update({
        sessionUpdate: "tool_call",
        toolCallId: "daemon_dev_server",
        title: "run_command",
        status: "in_progress",
        rawInput: { CommandLine: "pnpm exec next dev -p 3095", IsDaemon: true },
      });
      await f.respond(f.prompts[0]!, { stopReason: "end_turn" });
      await vi.waitFor(() => expect(endings(f.events)).toHaveLength(1));
      await vi.waitFor(() =>
        expect(f.events.filter(event => event.kind === "session_activity").at(-1)).toMatchObject({
          observation: { status: "idle" },
        }),
      );

      // If native summary later reports running (e.g. model wakes on daemon exit), activity reflects running then idle.
      read.mockResolvedValue("running");
      await vi.waitFor(() =>
        expect(f.events.filter(event => event.kind === "session_activity").at(-1)).toMatchObject({
          observation: { status: "running" },
        }),
      );
      const offset = f.events.length;
      f.update({
        sessionUpdate: "tool_call_update",
        toolCallId: "daemon_dev_server",
        status: "failed",
        content: [{ type: "text", text: "EADDRINUSE" }],
      });
      f.update({ sessionUpdate: "tool_call_update", toolCallId: "daemon_dev_server", status: "failed" });
      expect(f.events.slice(offset).filter(event => event.kind === "tool_output")).toEqual([
        expect.objectContaining({
          callId: "daemon_dev_server",
          outcome: "failed",
          attribution: { scope: "session" },
          output: [{ type: "text", text: "EADDRINUSE" }],
        }),
      ]);
      read.mockResolvedValue("idle");
      await vi.waitFor(() =>
        expect(f.events.filter(event => event.kind === "session_activity").at(-1)).toMatchObject({
          observation: { status: "idle" },
        }),
      );
    } finally { await f.lane.stop(); }
  });

  it("clears pending tools on cancelled and canceled terminal updates so session_activity returns to idle", async () => {
    vi.mocked(NativeSessionActivityReader.prototype.activity).mockResolvedValue("idle");
    const f = fixture({ pollMs: 5 });
    try {
      await f.lane.start({ text: "run check" });
      f.update({ sessionUpdate: "tool_call", toolCallId: "t_cancelled", title: "run_command", status: "in_progress" });
      f.update({ sessionUpdate: "tool_call", toolCallId: "t_canceled", title: "run_command", status: "in_progress" });
      await f.respond(f.prompts[0]!, { stopReason: "end_turn" });
      await vi.waitFor(() => expect(endings(f.events)).toHaveLength(1));
      expect(f.events.filter(event => event.kind === "session_activity").at(-1)).toMatchObject({
        observation: { status: "running" },
      });

      f.update({ sessionUpdate: "tool_call_update", toolCallId: "t_cancelled", status: "cancelled" });
      f.update({ sessionUpdate: "tool_call_update", toolCallId: "t_canceled", status: "canceled" });
      expect(
        f.events.filter(event => event.kind === "tool_output").map(event => ({
          callId: event.callId,
          outcome: event.outcome,
        })),
      ).toEqual([
        { callId: "t_cancelled", outcome: "failed" },
        { callId: "t_canceled", outcome: "failed" },
      ]);
      await vi.waitFor(() =>
        expect(f.events.filter(event => event.kind === "session_activity").at(-1)).toMatchObject({
          observation: { status: "idle" },
        }),
      );
    } finally { await f.lane.stop(); }
  });

  it("resets unownedContent once pending tools complete and a fresh idle sample precedes the next prompt", async () => {
    const f = fixture({ pollMs: 5 });
    try {
      await f.lane.start({ text: "first" });
      f.update({ sessionUpdate: "tool_call", toolCallId: "old", title: "run_command", status: "in_progress" });
      await f.respond(f.prompts[0]!, { stopReason: "end_turn" });
      f.update({ sessionUpdate: "tool_call_update", toolCallId: "old", status: "completed" });
      await vi.waitFor(() => expect(f.events.filter(event => event.kind === "session_activity").at(-1)).toMatchObject({ observation: { status: "idle" } }));
      await f.lane.send({ text: "next", mode: "idle" });
      f.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "FRESH_ROOT_REPLY" } });
      expect(f.events.at(-1)).toEqual({ kind: "assistant_message_delta", text: "FRESH_ROOT_REPLY" });
      await f.respond(f.prompts[1]!, { stopReason: "end_turn" });
      await vi.waitFor(() => expect(endings(f.events)).toHaveLength(2));
      expect(endings(f.events)[1]).toMatchObject({ outcome: "success" });
    } finally { await f.lane.stop(); }
  });

  it("keeps two ordinary rounds usable when a supported older version has unknown native activity", async () => {
    vi.mocked(NativeSessionActivityReader.prototype.activity).mockResolvedValue("unknown");
    const f = fixture({ version: "1.5.9" });
    const { session, events, close } = await openPublicAgySession(f, { launchId: "older-activity", instructions: "" });
    try {
      await session.start({ id: "first", kind: "user", text: "first" });
      for (let round = 0; round < 2; round++) {
        if (round) expect(await session.send({ id: "next", kind: "user", text: "next" })).toMatchObject({ status: "accepted" });
        f.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `REPLY_${round}` } });
        await f.respond(f.prompts[round]!, { stopReason: "end_turn" });
        await vi.waitFor(() => expect(events.filter(event => event.type === "turn_completed")).toHaveLength(round + 1));
        expect(session.snapshot()).toMatchObject({ state: "idle", activity: { status: "unknown" }, activeTurn: undefined });
      }
    } finally { await close(); }
    expect(events.filter(event => event.type === "assistant_message_completed").map(event => event.text)).toEqual(["REPLY_0", "REPLY_1"]);
  });

  it("does not assign an old background failure to a successful new prompt", async () => {
    const f = fixture();
    try {
      await f.lane.start({ text: "first" });
      f.update({ sessionUpdate: "tool_call", toolCallId: "old", title: "run_command", status: "in_progress" });
      await f.respond(f.prompts[0]!, { stopReason: "end_turn" });
      await vi.waitFor(() => expect(endings(f.events)).toHaveLength(1));
      await f.lane.send({ text: "new request", mode: "idle" });
      vi.mocked(NativeExecutionReader.prototype.terminal).mockResolvedValue({ outcome: "failed", errorMessage: "stale background failure" });
      f.update({ sessionUpdate: "tool_call_update", toolCallId: "old", status: "failed" });
      await f.respond(f.prompts[1]!, { stopReason: "end_turn" });
      await vi.waitFor(() => expect(endings(f.events)).toHaveLength(2));
      expect(endings(f.events)[1]).toMatchObject({ outcome: "unknown", stopReason: "end_turn" });
      expect(f.events.filter(event => event.kind === "error")).toHaveLength(0);
    } finally { await f.lane.stop(); }
  });

  it("polls native own work, retains unknown on read failure and fences a read during stop", async () => {
    const f = fixture();
    const read = vi.fn<() => Promise<"idle" | "running" | "unknown">>().mockResolvedValue("idle");
    const { lane, events } = createAgyLane(f, { activityReader: { activity: read }, activityPollMs: 5 });
    try {
      await lane.start({ text: "first" });
      await f.respond(f.prompts[0]!, { stopReason: "end_turn" });
      await vi.waitFor(() => expect(endings(events)).toHaveLength(1));
      read.mockResolvedValue("running");
      await vi.waitFor(() => expect(events.filter(event => event.kind === "session_activity").at(-1)).toMatchObject({ observation: { status: "running" } }));
      read.mockRejectedValue(new Error("private read failure"));
      await vi.waitFor(() => expect(events.filter(event => event.kind === "session_activity").at(-1)).toMatchObject({ observation: { status: "unknown" } }));
      read.mockResolvedValue("idle");
      await vi.waitFor(() => expect(events.filter(event => event.kind === "session_activity").at(-1)).toMatchObject({ observation: { status: "idle" } }));
      let release!: (status: "running") => void;
      read.mockImplementation(() => new Promise(resolve => { release = resolve; }));
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      const stop = lane.stop();
      const before = events.length;
      release("running");
      await stop;
      expect(events).toHaveLength(before);
      expect(JSON.stringify(events)).not.toContain("private read failure");
    } finally { await lane.stop(); }
  });

  it("does not extend the stop deadline when an advertised native close never answers", async () => {
    vi.useFakeTimers();
    const f = fixture({ hangClose: true });
    try {
      await f.lane.start({ text: "first" });
      const began = Date.now();
      const stopped = f.lane.stop({ forceAfterMs: 40 });
      expect(f.lane.stop({ forceAfterMs: 4000 })).toBe(stopped);
      await vi.advanceTimersByTimeAsync(39);
      expect(f.child.kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await stopped;
      expect(Date.now() - began).toBe(40);
      expect(f.child.kill).toHaveBeenCalledOnce();
      expect(f.requests.filter(request => request.method === "session/close")).toHaveLength(1);
    } finally { await f.lane.stop(); vi.useRealTimers(); }
  });

  it("runs busy steering and the next idle turn through the public SDK with one process", async () => {
    const f = fixture();
    const { session, host, spawnSpy: spawn, events, close } = await openPublicAgySession(f, { launchId: "public-agy" });
    try {
      expect(await session.start({ id: "first", kind: "user", text: "first" })).toMatchObject({ status: "accepted" });
      expect(await session.send({ id: "second", kind: "user", text: "second" })).toMatchObject({ status: "accepted", delivery: "steer" });
      await f.respond(f.prompts[0]!, { stopReason: "end_turn" });
      expect(session.snapshot().state).toBe("working");
      await f.respond(f.prompts[1]!, { stopReason: "end_turn" });
      await vi.waitFor(() => expect(session.snapshot().state).toBe("idle"));
      expect(await session.send({ id: "third", kind: "user", text: "third" })).toMatchObject({ status: "accepted" });
      await f.respond(f.prompts[2]!, { stopReason: "end_turn" });
      await vi.waitFor(() => expect(events.filter((event) => event.type === "turn_completed")).toHaveLength(2));
      expect(spawn).toHaveBeenCalledTimes(1);
    } finally { await close(); }
    expect(host.releases).toHaveLength(1);
  });

  it.each(["exit", "error"] as const)("clears activityTimer immediately on unexpected process %s without rescheduling", async (terminalEvent) => {
    vi.useFakeTimers();
    try {
      const f = fixture({ pollMs: 1_000 });
      const errors: unknown[] = [];
      f.lane.on("error", (error) => errors.push(error));
      await f.lane.start({ text: "watch" });
      expect(vi.getTimerCount()).toBe(1);
      if (terminalEvent === "exit") f.child.emit("exit", 17, null);
      else f.child.emit("error", new Error("boom"));
      expect(vi.getTimerCount()).toBe(0);
      if (terminalEvent === "error") expect(errors.map((error) => (error instanceof Error ? error.message : String(error)))).toEqual(["boom"]);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("emits internal_progress only when child conversations advance during an active prompt", async () => {
    const f = fixture({ version: "1.5.18" });
    let children = [
      { conversationId: "old-child", stepCount: 10, lastModifiedTime: "2026-11-27 18:00:00.000+00:00" },
    ];
    const readActivity = vi.fn(async () => "running" as const);
    const readChildren = vi.fn(async () => children.map((child) => ({ ...child })));
    const { lane, events } = createAgyLane(f, {
      activityReader: { activity: readActivity, childProgress: readChildren },
      activityPollMs: 5,
    });
    const subagentProgress = () => events.filter(
      (event) => event.kind === "internal_progress" && event.source === "agy.native" && event.itemType === "subagent_progress",
    );
    try {
      await lane.start({ text: "launch subagents" });
      await vi.waitFor(() => expect(readChildren.mock.calls.length).toBeGreaterThanOrEqual(3));
      expect(subagentProgress()).toHaveLength(0);

      children = [
        ...children,
        { conversationId: "sub-1", stepCount: 1, lastModifiedTime: "2026-11-27 18:01:00.000+00:00" },
      ];
      await vi.waitFor(() => expect(subagentProgress()).toHaveLength(1));

      const afterSpawn = subagentProgress().length;
      const callsBeforeStall = readChildren.mock.calls.length;
      await vi.waitFor(() => expect(readChildren.mock.calls.length).toBeGreaterThanOrEqual(callsBeforeStall + 3));
      expect(subagentProgress()).toHaveLength(afterSpawn);

      children = [
        children[0]!,
        { conversationId: "sub-1", stepCount: 2, lastModifiedTime: "2026-11-27 18:01:05.000+00:00" },
      ];
      await vi.waitFor(() => expect(subagentProgress()).toHaveLength(2));

      await f.respond(f.prompts[0]!, { stopReason: "end_turn" });
      await vi.waitFor(() => expect(endings(events)).toHaveLength(1));

      children = [
        children[0]!,
        { conversationId: "sub-1", stepCount: 3, lastModifiedTime: "2026-11-27 18:01:10.000+00:00" },
      ];
      const callsAfterIdle = readActivity.mock.calls.length;
      await vi.waitFor(() => expect(readActivity.mock.calls.length).toBeGreaterThanOrEqual(callsAfterIdle + 3));
      expect(subagentProgress()).toHaveLength(2);
    } finally {
      await lane.stop();
    }
  });

  it("delivers subagent internal_progress with the active turnId through the public SDK", async () => {
    const f = fixture({ version: "1.5.18", pollMs: 5 });
    let stepCount = 1;
    vi.spyOn(NativeSessionActivityReader.prototype, "activity").mockResolvedValue("running");
    vi.spyOn(NativeSessionActivityReader.prototype, "childProgress").mockImplementation(async () => [
      { conversationId: "sub-sdk", stepCount, lastModifiedTime: `2026-11-27 18:10:0${stepCount}.000+00:00` },
    ]);
    const { session, events, close } = await openPublicAgySession(f, { launchId: "subagent-sdk" });
    try {
      await session.start({ id: "first", kind: "user", text: "spawn subagent" });
      stepCount = 2;
      await vi.waitFor(() => expect(events.some(
        (event) => event.type === "internal_progress" && event.source === "agy.native" && event.itemType === "subagent_progress" && typeof event.turnId === "string",
      )).toBe(true), { timeout: 3_000 });
      await f.respond(f.prompts[0]!, { stopReason: "end_turn" });
      await vi.waitFor(() => expect(events.some((event) => event.type === "turn_completed")).toBe(true));
    } finally {
      await close();
    }
  });

  it("does not latch session-only output across clean turns when native summary activity lags running before settling idle", async () => {
    let clock = 1_000;
    let activityStatus: "running" | "idle" | "unknown" = "running";
    const readActivity = vi.fn(async () => activityStatus);
    const f = fixture({ version: "1.5.18" });
    const { lane, events } = createAgyLane(f, {
      activityReader: { activity: readActivity },
      activityPollMs: 5,
      postTurnActivitySettleMs: 5_000,
      now: () => clock,
    });
    try {
      activityStatus = "idle";
      await lane.start({ text: "first" });
      activityStatus = "running";
      await f.respond(f.prompts[0]!, { stopReason: "end_turn" });
      await vi.waitFor(() => expect(endings(events)).toHaveLength(1));

      clock = 2_300;
      const callsAfterTurnEnd = readActivity.mock.calls.length;
      await vi.waitFor(() => expect(readActivity.mock.calls.length).toBeGreaterThanOrEqual(callsAfterTurnEnd + 3));
      expect(events.filter((event) => event.kind === "session_activity").at(-1)).toMatchObject({
        observation: { status: "running" },
      });

      clock = 2_500;
      activityStatus = "idle";
      await vi.waitFor(() => expect(events.filter((event) => event.kind === "session_activity").at(-1)).toMatchObject({
        observation: { status: "idle" },
      }));

      await lane.send({ text: "second", mode: "idle" });
      const offset = events.length;
      f.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "ROOT_THOUGHT" } });
      f.update({ sessionUpdate: "tool_call", toolCallId: "root-tool", title: "read_file", status: "in_progress" });
      f.update({ sessionUpdate: "tool_call_update", toolCallId: "root-tool", status: "completed", content: "ok" });
      f.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ROOT_REPLY" } });

      const turnTwoEvents = events.slice(offset);
      expect(turnTwoEvents.find((event) => event.kind === "assistant_reasoning_delta")).toEqual({
        kind: "assistant_reasoning_delta",
        text: "ROOT_THOUGHT",
      });
      expect(turnTwoEvents.find((event) => event.kind === "tool_call")).toMatchObject({
        kind: "tool_call",
        callId: "root-tool",
      });
      expect(turnTwoEvents.find((event) => event.kind === "tool_call")?.attribution).toBeUndefined();
      expect(turnTwoEvents.find((event) => event.kind === "tool_output")?.attribution).toBeUndefined();
      expect(turnTwoEvents.find((event) => event.kind === "assistant_message_delta")).toEqual({
        kind: "assistant_message_delta",
        text: "ROOT_REPLY",
      });
      expect(turnTwoEvents.filter((event) => event.kind === "internal_progress")).toHaveLength(0);
    } finally {
      await lane.stop();
    }
  });

  it("latches session-only output when native activity stays running past the settle window or resumes after idle", async () => {
    for (const mode of ["past_settle", "after_idle"] as const) {
      let clock = 1_000;
      let activityStatus: "running" | "idle" | "unknown" = "idle";
      const readActivity = vi.fn(async () => activityStatus);
      const f = fixture({ version: "1.5.18" });
      const { lane, events } = createAgyLane(f, {
        activityReader: { activity: readActivity },
        activityPollMs: 5,
        postTurnActivitySettleMs: 5_000,
        now: () => clock,
      });
      try {
        await lane.start({ text: "first" });
        activityStatus = "running";
        await f.respond(f.prompts[0]!, { stopReason: "end_turn" });
        await vi.waitFor(() => expect(endings(events)).toHaveLength(1));

        if (mode === "past_settle") {
          clock = 6_500;
          const calls = readActivity.mock.calls.length;
          await vi.waitFor(() => expect(readActivity.mock.calls.length).toBeGreaterThanOrEqual(calls + 2));
        } else {
          activityStatus = "idle";
          await vi.waitFor(() => expect(events.filter((event) => event.kind === "session_activity").at(-1)).toMatchObject({
            observation: { status: "idle" },
          }));
          clock = 2_000;
          activityStatus = "running";
          await vi.waitFor(() => expect(events.filter((event) => event.kind === "session_activity").at(-1)).toMatchObject({
            observation: { status: "running" },
          }));
        }

        await lane.send({ text: "second", mode: "idle" });
        f.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SESSION_SCOPED" } });
        expect(events.at(-1)).toMatchObject({
          kind: "assistant_message_delta",
          text: "SESSION_SCOPED",
          attribution: { scope: "session" },
        });
      } finally {
        await lane.stop();
      }
    }
  });

  it("emits throttled root internal_progress for live session-scoped ACP updates only during an active root turn", async () => {
    let clock = 10_000;
    const readActivity = vi.fn(async () => "running" as const);
    const f = fixture({ version: "1.5.18" });
    const { lane, events } = createAgyLane(f, {
      activityReader: { activity: readActivity },
      activityPollMs: 5,
      sessionProgressMinIntervalMs: 1_000,
      now: () => clock,
    });
    const rootProgress = (slice: AdapterEvent[]) => slice.filter(
      (event): event is Extract<AdapterEvent, { kind: "internal_progress" }> =>
        event.kind === "internal_progress" && event.source === "agy.acp" && !event.attribution,
    );
    try {
      await lane.start({ text: "first" });
      f.update({ sessionUpdate: "tool_call", toolCallId: "bg-tool", title: "run_command", status: "in_progress" });
      await f.respond(f.prompts[0]!, { stopReason: "end_turn" });
      await vi.waitFor(() => expect(endings(events)).toHaveLength(1));

      const idleOffset = events.length;
      clock = 20_000;
      f.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "IDLE_THOUGHT" } });
      f.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "IDLE_TEXT" } });
      f.update({ sessionUpdate: "tool_call_update", toolCallId: "bg-tool", status: "in_progress" });
      f.update({ sessionUpdate: "plan", entries: [] });
      expect(rootProgress(events.slice(idleOffset))).toHaveLength(0);

      await lane.send({ text: "second", mode: "idle" });
      const activeOffset = events.length;

      clock = 30_000;
      f.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "THINKING" } });
      clock = 30_400;
      f.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "THROTTLED_TEXT" } });
      clock = 31_000;
      f.update({ sessionUpdate: "tool_call", toolCallId: "active-tool", title: "run_command", status: "in_progress" });
      clock = 32_000;
      f.update({ sessionUpdate: "tool_call_update", toolCallId: "active-tool", status: "in_progress" });
      clock = 33_000;
      f.update({ sessionUpdate: "tool_call_update", toolCallId: "active-tool", status: "completed", content: "done" });
      clock = 34_000;
      f.update({ sessionUpdate: "plan", entries: [] });
      clock = 35_000;
      f.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "" } });

      expect(rootProgress(events.slice(activeOffset)).map((event) => event.itemType)).toEqual([
        "session_reasoning",
        "session_tool_call",
        "session_tool_update",
        "session_tool_output",
        "session_plan",
      ]);

      const silentCount = rootProgress(events.slice(activeOffset)).length;
      clock = 50_000;
      const callsBeforeSilent = readActivity.mock.calls.length;
      await vi.waitFor(() => expect(readActivity.mock.calls.length).toBeGreaterThanOrEqual(callsBeforeSilent + 3));
      expect(rootProgress(events.slice(activeOffset))).toHaveLength(silentCount);
    } finally {
      await lane.stop();
    }
  });

  it("delivers session-scoped ACP internal_progress with the active turnId through the public SDK without mutating root text or tool counts", async () => {
    const f = fixture({ version: "1.5.18", pollMs: 5 });
    const { session, events, close } = await openPublicAgySession(f, { launchId: "session-liveness-sdk" });
    try {
      await session.start({ id: "first", kind: "user", text: "start bg" });
      f.update({ sessionUpdate: "tool_call", toolCallId: "bg-1", title: "run_command", status: "in_progress" });
      await f.respond(f.prompts[0]!, { stopReason: "end_turn" });
      await vi.waitFor(() => expect(events.filter((event) => event.type === "turn_completed")).toHaveLength(1));

      const turnTwoOffset = events.length;
      const sent = await session.send({ id: "second", kind: "user", text: "follow up" });
      expect(sent).toMatchObject({ status: "accepted" });
      const turnTwoId = sent.status === "accepted" ? sent.turnId : "";

      f.update({ sessionUpdate: "tool_call", toolCallId: "s-tool", title: "read_file", status: "in_progress" });
      f.update({ sessionUpdate: "tool_call_update", toolCallId: "s-tool", status: "completed", content: "ok" });
      f.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SESSION_BODY" } });
      await f.respond(f.prompts[1]!, { stopReason: "end_turn" });
      await vi.waitFor(() => expect(events.filter((event) => event.type === "turn_completed")).toHaveLength(2));

      const turnTwoEvents = events.slice(turnTwoOffset);
      expect(turnTwoEvents).toContainEqual(expect.objectContaining({
        type: "internal_progress",
        turnId: turnTwoId,
        source: "agy.acp",
      }));
      expect(turnTwoEvents.filter((event) => event.type === "assistant_message_completed")).toHaveLength(0);
      expect(turnTwoEvents.filter((event) => event.type === "tool_started" || event.type === "tool_finished")).toHaveLength(0);
      expect(turnTwoEvents).toContainEqual(expect.objectContaining({
        type: "activity",
        attribution: { scope: "session" },
        kind: "assistant_message_completed",
      }));
      expect(session.snapshot().diagnostics.metrics.outstandingToolUses).toBe(0);
    } finally {
      await close();
    }
  });

  it("materializes and updates AGENTS.md across launch and resume without systemPrompt append or CLAUDE.md alias", async () => {
    const first = fixture({ version: "1.5.18" });
    writeFileSync(join(first.directory, "AGENTS.md"), "stale rules");
    symlinkSync("AGENTS.md", join(first.directory, "CLAUDE.md"));
    const host = createFakeAgentDriverHost();
    const v1 = await openPublicAgySession(first, { launchId: "agy-rules-v1", instructions: "v1 rules", host });
    try {
      expect(await v1.session.start({ id: "first", kind: "user", text: "hi" })).toMatchObject({ status: "accepted" });
      expect(readFileSync(join(first.directory, "AGENTS.md"), "utf8")).toBe("v1 rules");
      expect(existsSync(join(first.directory, "CLAUDE.md"))).toBe(false);
      expect(first.requests.find((message) => message.method === "session/new")?.params?._meta).toBeUndefined();
    } finally {
      await v1.close();
    }

    const second = fixture({ resume: "native", listedCwd: first.directory, version: "1.5.18" });
    const v2 = await openPublicAgySession(second, {
      launchId: "agy-rules-v2",
      workingDirectory: first.directory,
      instructions: "v2 rules",
      resumeSessionId: "native",
      host,
    });
    try {
      expect(await v2.session.start({ id: "second", kind: "user", text: "continue" })).toMatchObject({ status: "accepted" });
      expect(readFileSync(join(first.directory, "AGENTS.md"), "utf8")).toBe("v2 rules");
      expect(existsSync(join(first.directory, "CLAUDE.md"))).toBe(false);
      expect(second.requests.find((message) => message.method === "session/resume")?.params?._meta).toBeUndefined();
    } finally {
      await v2.close();
    }
  });

  it("retries with a fresh process on transient empty ACP model catalog during session/new without resuming the orphan session", async () => {
    const first = fixture({ version: "1.5.32", emptyCatalog: true, resume: "orphan-session-1" });
    const second = fixture({ version: "1.5.32", resume: "fresh-session-2" });
    const { session, spawnSpy, events, close } = await openPublicAgySession([first, second], {
      launchId: "agy-empty-retry-new",
      model: { kind: "named", name: "gemini-flash" },
    });
    try {
      expect(await session.start({ id: "first", kind: "user", text: "hello" })).toMatchObject({ status: "accepted" });
      expect(spawnSpy).toHaveBeenCalledTimes(2);
      expect(first.requests.some((request) => request.method === "session/close" && request.params?.sessionId === "orphan-session-1")).toBe(true);
      expect(first.child.kill).toHaveBeenCalled();
      expect(first.prompts).toHaveLength(0);
      expect(second.requests.filter((request) => request.method === "session/new")).toHaveLength(1);
      expect(second.requests.some((request) => request.method === "session/resume")).toBe(false);
      expect(second.requests).toContainEqual(expect.objectContaining({
        method: "session/set_config_option",
        params: { sessionId: "fresh-session-2", configId: "model", value: "gemini-flash" },
      }));
      expect(second.prompts).toHaveLength(1);
      await vi.waitFor(() => expect(events.filter((event) => event.type === "session_started")).toEqual([
        expect.objectContaining({ type: "session_started", backendSessionId: "fresh-session-2" }),
      ]));
    } finally {
      await close();
    }
  });

  it("retries empty ACP model catalog on session/resume while preserving the original resumeSessionId and on effort-only default model", async () => {
    const resumeAttempt1 = fixture({ version: "1.5.32", emptyCatalog: true, resume: "saved-session", listedCwd: undefined });
    const resumeAttempt2 = fixture({ version: "1.5.32", resume: "saved-session", listedCwd: resumeAttempt1.directory });
    const host = createFakeAgentDriverHost();
    const resumed = await openPublicAgySession([resumeAttempt1, resumeAttempt2], {
      launchId: "agy-empty-retry-resume",
      model: { kind: "named", name: "gemini-flash" },
      resumeSessionId: "saved-session",
      host,
    });
    try {
      expect(await resumed.session.start({ id: "resume-1", kind: "user", text: "continue" })).toMatchObject({ status: "accepted" });
      expect(resumed.spawnSpy).toHaveBeenCalledTimes(2);
      expect(resumeAttempt1.child.kill).toHaveBeenCalled();
      expect(resumeAttempt2.requests).toContainEqual(expect.objectContaining({
        method: "session/resume",
        params: expect.objectContaining({ sessionId: "saved-session" }),
      }));
      expect(resumeAttempt2.requests.some((request) => request.method === "session/new")).toBe(false);
      expect(resumeAttempt2.prompts).toHaveLength(1);
      await vi.waitFor(() => expect(resumed.events.filter((event) => event.type === "session_started")).toEqual([
        expect.objectContaining({ type: "session_started", backendSessionId: "saved-session" }),
      ]));
      expect(resumed.session.snapshot().acquisition).toEqual({ status: "resumed", evidence: "native_api" });
    } finally {
      await resumed.close();
    }

    const effortAttempt1 = fixture({ version: "1.5.32", emptyCatalog: true, resume: "orphan-effort" });
    const effortAttempt2 = fixture({ version: "1.5.32", resume: "effort-session" });
    const effort = await openPublicAgySession([effortAttempt1, effortAttempt2], {
      launchId: "agy-empty-retry-effort",
      reasoningEffort: "high",
      host,
    });
    try {
      expect(await effort.session.start({ id: "effort-1", kind: "user", text: "think hard" })).toMatchObject({ status: "accepted" });
      expect(effort.spawnSpy).toHaveBeenCalledTimes(2);
      expect(effortAttempt1.child.kill).toHaveBeenCalled();
      expect(effortAttempt2.requests).toContainEqual(expect.objectContaining({
        method: "session/set_config_option",
        params: { sessionId: "effort-session", configId: "thought_level", value: "high" },
      }));
      expect(effortAttempt2.prompts).toHaveLength(1);
    } finally {
      await effort.close();
    }
  });

  it("surfaces retryable failed_to_start after exhausting empty-catalog retries and keeps non-empty missing models fast-failing as incompatible_configuration", async () => {
    const a1 = fixture({ version: "1.5.32", emptyCatalog: true, resume: "e1" });
    const a2 = fixture({ version: "1.5.32", emptyCatalog: true, resume: "e2" });
    const a3 = fixture({ version: "1.5.32", emptyCatalog: true, resume: "e3" });
    const host = createFakeAgentDriverHost();
    const exhausted = await openPublicAgySession([a1, a2, a3], {
      launchId: "agy-empty-exhausted",
      model: { kind: "named", name: "gemini-flash" },
      host,
    });
    try {
      const receipt = await exhausted.session.start({ id: "first", kind: "user", text: "hello" });
      expect(receipt).toMatchObject({
        status: "rejected",
        reason: "runtime_unavailable",
        error: {
          category: "process",
          code: "transient_start_failure",
          retryable: true,
          message: expect.stringContaining("Antigravity CLI model catalog is temporarily unavailable"),
        },
      });
      expect(exhausted.spawnSpy).toHaveBeenCalledTimes(3);
      expect(a1.child.kill).toHaveBeenCalled();
      expect(a2.child.kill).toHaveBeenCalled();
      expect(a3.child.kill).toHaveBeenCalled();
      expect(await exhausted.session.closed).toMatchObject({
        outcome: "failed_to_start",
        error: { code: "transient_start_failure", retryable: true },
      });
    } finally {
      await exhausted.close();
    }

    const nonEmpty = fixture({ version: "1.5.32" });
    const missingModel = await openPublicAgySession(nonEmpty, {
      launchId: "agy-missing-model",
      model: { kind: "named", name: "nonexistent-model" },
      host,
    });
    try {
      const receipt = await missingModel.session.start({ id: "missing", kind: "user", text: "hello" });
      expect(receipt).toMatchObject({
        status: "rejected",
        reason: "runtime_unavailable",
        error: {
          category: "configuration",
          code: "incompatible_configuration",
          retryable: false,
          message: "Configured Antigravity CLI model is unavailable",
        },
      });
      expect(missingModel.spawnSpy).toHaveBeenCalledTimes(1);
      expect(nonEmpty.child.kill).toHaveBeenCalled();
      expect(nonEmpty.prompts).toHaveLength(0);
    } finally {
      await missingModel.close();
    }
  });

  it("classifies empty ACP model catalog as transient_start_failure at the lane boundary and cancels retry backoff on session.stop()", async () => {
    const direct = fixture({ version: "1.5.32", emptyCatalog: true, resume: "orphan-direct" });
    const { lane: directLane } = createAgyLane(
      direct,
      { handshakeTimeoutMs: 100 },
      { config: { runtimeConfig: { model: { kind: "named", name: "gemini-flash" } } } },
    );
    expect(await directLane.start({ text: "hello" })).toEqual({
      ok: false,
      reason: "transient_start_failure",
      error: "Antigravity CLI model catalog is temporarily unavailable",
    });
    expect(direct.requests.some((request) => request.method === "session/close" && request.params?.sessionId === "orphan-direct")).toBe(true);
    expect(direct.child.kill).toHaveBeenCalled();

    let firstKilled!: () => void;
    const killedPromise = new Promise<void>((resolve) => { firstKilled = resolve; });
    const first = fixture({ version: "1.5.32", emptyCatalog: true, resume: "orphan-cancel" });
    const originalKill = first.child.kill;
    first.child.kill = vi.fn((signal?: Parameters<typeof originalKill>[0]) => {
      const result = originalKill(signal);
      firstKilled();
      return result;
    });
    const { session, spawnSpy: spawn } = await openPublicAgySession(first, {
      launchId: "agy-cancel-backoff",
      model: { kind: "named", name: "gemini-flash" },
      collect: false,
    });
    const starting = session.start({ id: "cancel-1", kind: "user", text: "hello" });
    await killedPromise;
    await session.stop({ reason: "owner_request", forceAfterMs: 0 });
    expect(await starting).toEqual({ status: "rejected", reason: "closed" });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(first.prompts).toHaveLength(0);
  });

  it("threads resolved appDataDir through AgyDriver.spawn() and AgyAcpLane native readers", async () => {
    const root = mkdtempSync(join(tmpdir(), "agy-app-data-dir-"));
    roots.push(root);
    const geminiDir = join(root, ".gemini");
    const slotRel = "../.alook/runtime-homes/agy/default";
    const slotAbs = join(root, ".alook", "runtime-homes", "agy", "default");
    mkdirSync(join(slotAbs, "conversations"), { recursive: true });
    writeFileSync(join(slotAbs, "conversations", "custom-slot-sess.db"), "");

    // AgyDriver.spawn() passes --app-data-dir from hostStatic AGY_APP_DATA_DIR (never forcing file token storage)
    const argsFile = join(root, "spawn-args.json");
    const fakeBin = join(root, "fake-agy.mjs");
    writeFileSync(
      fakeBin,
      `import { writeFileSync } from "node:fs";\n`
      + `writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify({ argv: process.argv.slice(2), `
      + `forceFile: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE ?? null }));\n`,
    );
    const driver = new AgyDriver();
    const spawnCtx = fakeLaunchContext("agy", root, {
      config: { runtimeConfig: { model: { kind: "default" }, command: process.execPath } },
      prepared: {
        environmentLayers: {
          base: { HOME: root, USERPROFILE: root, PATH: readEnvCaseInsensitive(process.env, "PATH") },
          hostStatic: { AGY_APP_DATA_DIR: slotRel },
          identityProtected: {},
          platformProtected: {},
          runtimeProtected: {},
          networkProtected: {},
          credentialSensitive: {},
        },
        release: async () => {},
      },
    });
    // Use fake script via executable command override only on POSIX
    if (process.platform !== "win32") {
      const shBin = join(root, "fake-agy.sh");
      writeFileSync(
        shBin,
        `#!/bin/sh\n"${process.execPath}" "${fakeBin}" "$@"\n`,
        { mode: 0o755 },
      );
      const spawned = await driver.spawn({
        ...spawnCtx,
        config: { runtimeConfig: { model: { kind: "default" }, command: shBin } },
      });
      expect(spawned.stateHome).toBe(geminiDir);
      expect(spawned.appDataDir).toBe(slotRel);
      await new Promise<void>((resolve) => spawned.process.on("close", () => resolve()));
      const captured = JSON.parse(readFileSync(argsFile, "utf8")) as { argv: string[]; forceFile: string | null };
      expect(captured.argv).toEqual([
        "acp",
        "--process-per-session",
        "--gemini-dir",
        geminiDir,
        "--app-data-dir",
        slotRel,
      ]);
      expect(captured.forceFile).toBeNull();
    }

    // AgyAcpLane checks session DB existence in spawned.appDataDir (not hardcoded antigravity-cli)
    const f = fixture({
      resume: "custom-slot-sess",
      listedCwd: null,
      resumeError: "Failed to read session custom-slot-sess",
    });
    const lane = new AgyAcpLane(
      { spawn: async () => ({ process: f.process, stateHome: geminiDir, appDataDir: slotRel }) },
      f.ctx,
      { handshakeTimeoutMs: 100, readSessionWorkspaces: async () => null },
    );
    // DB exists in custom slot -> transient error (NOT reset_required)
    await expect(lane.start({ text: "resume", sessionId: "custom-slot-sess" }))
      .rejects.toThrow("Failed to read session custom-slot-sess");

    // DB absent in default antigravity-cli -> reset_required
    const fMissing = fixture({
      resume: "custom-slot-sess",
      listedCwd: null,
      resumeError: "Failed to read session custom-slot-sess",
    });
    const laneDefaultSlot = new AgyAcpLane(
      { spawn: async () => ({ process: fMissing.process, stateHome: geminiDir, appDataDir: "antigravity-cli" }) },
      fMissing.ctx,
      { handshakeTimeoutMs: 100, readSessionWorkspaces: async () => null },
    );
    expect(await laneDefaultSlot.start({ text: "resume", sessionId: "custom-slot-sess" }))
      .toMatchObject({ ok: false, reason: "reset_required" });
  });

  it("returns unsupported from AgyAcpLane.updateSettings when a model change is requested", async () => {
    const f = fixture();
    const lane = new AgyAcpLane(
      { spawn: async () => ({ process: f.process }) },
      f.ctx,
      { handshakeTimeoutMs: 100 },
    );
    await expect(
      lane.updateSettings({ reasoningEffort: "high", model: "gemini-2.5-pro" }),
    ).resolves.toEqual({ status: "unsupported" });
  });
});
