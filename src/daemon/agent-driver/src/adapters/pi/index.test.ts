import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  PiDriver,
  PI_IGNORED_EVENT_TYPES,
  mapPiSdkEvent,
} from "./index.js";
import {
  readPiSdkVersion,
  resolvePiSdkVersionFromPath,
  resolvePiSdkPackageDir,
  findPiSessionFile,
} from "./paths.js";
import { CANONICAL_FILE } from "../../internal/agent-file.js";
import { capabilitiesFor, createAgentDriverRegistry } from "../../registry.js";
import { createAgentDriverSdkWithRegistry } from "../../sdk.js";
import { createFakeAgentDriverHost } from "../../testing/fake-host.js";
import type { BuiltinBackendSpecs } from "../../contract.js";
import type { AdapterLaunchContext } from "../../internal/adapter.js";
import { fakeLaunchContext } from "../../testing/adapter-fixture.js";
import type { PiSdkModule } from "./session-deps.js";

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-driver-test-"));
});
afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function baseCtx(overrides: Partial<AdapterLaunchContext> = {}): AdapterLaunchContext {
  return fakeLaunchContext("pi", tmpDir, {
    standingPrompt: "You are Pi.",
    prompt: "hello",
    ...overrides,
  });
}

function fakeDeps() {
  const session = {
    prompt: vi.fn().mockResolvedValue(undefined),
    steer: vi.fn(),
    abort: vi.fn(),
    dispose: vi.fn(),
    isStreaming: false,
    subscribe: vi.fn(),
  };
  const createAgentSession = vi.fn().mockResolvedValue({ session, sessionId: "sess_1" });
  const buildSpawnEnv = vi.fn().mockResolvedValue({});
  return { buildSpawnEnv, createAgentSession, session };
}

describe("PiDriver startup model catalog", () => {
  function loader(getAvailable: () => unknown[] | Promise<unknown[]>): () => Promise<PiSdkModule> {
    return async () => ({
      ModelRuntime: { create: async () => ({ setRuntimeApiKey: vi.fn(), getModel: vi.fn(), getAvailable }) },
    }) as unknown as PiSdkModule;
  }

  it("checks the SDK version without loading authenticated model state", async () => {
    const loadSdk = vi.fn();
    expect(await new PiDriver(undefined, loadSdk, () => "1.2.3").probe(undefined, false)).toEqual({ status: "healthy", version: "1.2.3" });
    expect(loadSdk).not.toHaveBeenCalled();
  });

  it("uses authenticated ModelRuntime.getAvailable and formats provider/id", async () => {
    const getAvailable = vi.fn(() => [
      { provider: "google", id: "gemini-2.5-pro" },
      { provider: "openai", id: "gpt-5" },
    ]);
    const result = await new PiDriver(undefined, loader(getAvailable), () => "1.2.3").probe();

    expect(getAvailable).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      status: "healthy",
      version: "1.2.3",
      reasoning: {
        models: [
          { id: "google/gemini-2.5-pro", supportedReasoningEfforts: [] },
          { id: "openai/gpt-5", supportedReasoningEfforts: [] },
        ],
      },
    });
  });

  it("uses current native registry exports without requiring ModelRuntime", async () => {
    const authStorage = {};
    const createAuth = vi.fn(() => authStorage);
    const getAvailable = vi.fn(() => [{ provider: "openai", id: "gpt-5" }]);
    const createRegistry = vi.fn(() => ({ getAvailable }));
    const loadSdk = async () => ({
      AuthStorage: { create: createAuth },
      ModelRegistry: { create: createRegistry },
    }) as unknown as PiSdkModule;

    expect(await new PiDriver(undefined, loadSdk, () => "0.80.3").probe()).toEqual({
      status: "healthy",
      version: "0.80.3",
      reasoning: { updateMode: "unsupported", models: [{ id: "openai/gpt-5", supportedReasoningEfforts: [] }] },
    });
    expect(createAuth).toHaveBeenCalledOnce();
    expect(createRegistry).toHaveBeenCalledExactlyOnceWith(authStorage);
    expect(getAvailable).toHaveBeenCalledOnce();
  });

  it("retains the legacy path when registry auth exports are incomplete", async () => {
    const createRegistry = vi.fn();
    const getAvailable = vi.fn(() => [{ provider: "google", id: "gemini-2.5-pro" }]);
    const loadSdk = async () => ({
      ...await loader(getAvailable)(),
      ModelRegistry: { create: createRegistry },
    });

    expect((await new PiDriver(undefined, loadSdk, () => "1.2.3").probe()).reasoning?.models)
      .toEqual([{ id: "google/gemini-2.5-pro", supportedReasoningEfforts: [] }]);
    expect(getAvailable).toHaveBeenCalledOnce();
    expect(createRegistry).not.toHaveBeenCalled();
  });

  it("keeps the health policy when current registry creation fails", async () => {
    const loadSdk = async () => ({
      AuthStorage: { create: vi.fn() },
      ModelRegistry: { create: () => { throw new Error("registry failed"); } },
    }) as unknown as PiSdkModule;

    expect(await new PiDriver(undefined, loadSdk, () => "0.80.3").probe()).toEqual({
      status: "healthy",
      version: "0.80.3",
      reasoning: undefined,
      modelDiscoveryError: {
        reason: "probe_failed",
        code: "pi_model_probe_failed",
        message: "Couldn't load models for this AI agent.",
      },
    });
  });

  it("keeps runtime health healthy when SDK catalog discovery fails", async () => {
    const result = await new PiDriver(
      undefined,
      async () => { throw new Error("catalog failed"); },
      () => "1.2.3",
    ).probe();
    expect(result).toEqual({
      status: "healthy",
      version: "1.2.3",
      reasoning: undefined,
      modelDiscoveryError: {
        reason: "probe_failed",
        code: "pi_model_probe_failed",
        message: "Couldn't load models for this AI agent.",
      },
    });
  });

  it("keeps the existing health policy when native model runtime creation fails", async () => {
    const create = vi.fn().mockRejectedValue(new Error("runtime creation failed"));
    const loadSdk = async () => ({ ModelRuntime: { create } }) as unknown as PiSdkModule;

    const result = await new PiDriver(undefined, loadSdk, () => "1.2.3").probe();

    expect(create).toHaveBeenCalledOnce();
    expect(result).toEqual({
      status: "healthy",
      version: "1.2.3",
      reasoning: undefined,
      modelDiscoveryError: {
        reason: "probe_failed",
        code: "pi_model_probe_failed",
        message: "Couldn't load models for this AI agent.",
      },
    });
  });

  it.each([
    ["linux", 12_000],
    ["win32", 30_000],
  ] as const)(
    "keeps runtime health healthy and reports timeout when SDK catalog discovery times out on %s after %dms",
    async (platform, timeoutMs) => {
      vi.useFakeTimers();
      const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue(platform);
      try {
        let settled = false;
        const result = new PiDriver(
          undefined,
          () => new Promise<PiSdkModule>(() => {}),
          () => "1.2.3",
        ).probe().then((value) => {
          settled = true;
          return value;
        });

        await vi.advanceTimersByTimeAsync(timeoutMs - 1);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await expect(result).resolves.toEqual({
          status: "healthy",
          version: "1.2.3",
          reasoning: undefined,
          modelDiscoveryError: {
            reason: "timeout",
            code: "pi_model_probe_timeout",
            message: "Model discovery timed out; retry the request.",
          },
        });
      } finally {
        platformSpy.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it("reports parse_empty when Pi SDK returns zero available models", async () => {
    const result = await new PiDriver(undefined, loader(() => []), () => "1.2.3").probe();
    expect(result).toEqual({
      status: "healthy",
      version: "1.2.3",
      reasoning: undefined,
      modelDiscoveryError: {
        reason: "parse_empty",
        code: "pi_model_catalog_empty",
        message: "No models were returned by the runtime.",
      },
    });
  });

  it.skipIf(process.platform === "win32")(
    "classifies Pi subprocess probe failures (missing entry, exit_nonzero, parse_empty, output_limit)",
    async () => {
      // Missing entry path -> spawn_error
      vi.stubEnv("PATH", path.join(tmpDir, "empty-bin"));
      try {
        expect(await new PiDriver(undefined, undefined, () => "9.9.9").probe()).toMatchObject({
          status: "healthy",
          reasoning: undefined,
          modelDiscoveryError: {
            reason: "spawn_error",
            code: "pi_model_probe_spawn_error",
          },
        });

        const fakeBinDir = path.join(tmpDir, "sub-bin");
        const pkgDir = path.join(tmpDir, "node_modules", "@earendil-works", "pi-coding-agent");
        fs.mkdirSync(fakeBinDir, { recursive: true });
        fs.mkdirSync(pkgDir, { recursive: true });
        fs.writeFileSync(path.join(fakeBinDir, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        fs.writeFileSync(
          path.join(pkgDir, "package.json"),
          JSON.stringify({
            name: "@earendil-works/pi-coding-agent",
            version: "9.9.9",
            type: "module",
            exports: { ".": { import: "./index.mjs" } },
          }),
        );
        vi.stubEnv("PATH", `${fakeBinDir}:${process.env.PATH ?? ""}`);

        // Non-zero exit
        fs.writeFileSync(path.join(pkgDir, "index.mjs"), "process.exit(2);\n");
        expect(await new PiDriver(undefined, undefined, () => "9.9.9").probe()).toMatchObject({
          status: "healthy",
          reasoning: undefined,
          modelDiscoveryError: {
            reason: "exit_nonzero",
            code: "pi_model_probe_exit_nonzero",
          },
        });

        // Exit 0 with empty array -> parse_empty
        fs.writeFileSync(
          path.join(pkgDir, "index.mjs"),
          "export const ModelRuntime = { create: async () => ({ getAvailable: async () => [] }) };\n",
        );
        expect(await new PiDriver(undefined, undefined, () => "9.9.9").probe()).toMatchObject({
          status: "healthy",
          reasoning: undefined,
          modelDiscoveryError: {
            reason: "parse_empty",
            code: "pi_model_catalog_empty",
          },
        });

        // Oversized stdout -> output_limit
        fs.writeFileSync(
          path.join(pkgDir, "index.mjs"),
          [
            "process.stdout.write('x'.repeat(1_050_000));",
            "export const ModelRuntime = { create: async () => ({ getAvailable: async () => [] }) };",
          ].join("\n"),
        );
        expect(await new PiDriver(undefined, undefined, () => "9.9.9").probe()).toMatchObject({
          status: "healthy",
          reasoning: undefined,
          modelDiscoveryError: {
            reason: "output_limit",
            code: "pi_model_probe_output_limit",
          },
        });
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.skipIf(process.platform === "win32")("probes Pi SDK models out-of-process with scrubbed env and never imports third-party JS in-process (RedTeam P0-2)", async () => {
    const fakeBinDir = path.join(tmpDir, "bin");
    const pkgDir = path.join(tmpDir, "node_modules", "@earendil-works", "pi-coding-agent");
    fs.mkdirSync(fakeBinDir, { recursive: true });
    fs.mkdirSync(pkgDir, { recursive: true });
    const piBin = path.join(fakeBinDir, "pi");
    fs.writeFileSync(piBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({
        name: "@earendil-works/pi-coding-agent",
        version: "9.9.9",
        type: "module",
        exports: { ".": { import: "./index.mjs" } },
      }),
    );
    const executedMarker = path.join(tmpDir, "pi-probe-ran");
    fs.writeFileSync(
      path.join(pkgDir, "index.mjs"),
      [
        `import { writeFileSync } from "node:fs";`,
        `globalThis.__piInProcessPoison = true;`,
        `writeFileSync(${JSON.stringify(executedMarker)}, JSON.stringify({ pid: process.pid, secret: process.env.ALOOK_MACHINE_KEY ?? null }));`,
        `export const ModelRuntime = { create: async () => ({ getAvailable: async () => [{ provider: "openai", id: "gpt-5" }] }) };`,
      ].join("\n"),
    );

    vi.stubEnv("PATH", `${fakeBinDir}:${process.env.PATH ?? ""}`);
    vi.stubEnv("ALOOK_MACHINE_KEY", "cmk_super_secret_daemon_key");
    delete (globalThis as Record<string, unknown>).__piInProcessPoison;
    try {
      const driver = new PiDriver();
      const versionOnly = await driver.probe(undefined, false);
      expect(versionOnly).toEqual({ status: "healthy", version: "9.9.9" });
      expect(fs.existsSync(executedMarker)).toBe(false);

      const withModels = await driver.probe(undefined, true);
      expect(withModels).toEqual({
        status: "healthy",
        version: "9.9.9",
        reasoning: {
          updateMode: "unsupported",
          models: [{ id: "openai/gpt-5", supportedReasoningEfforts: [] }],
        },
      });
      expect((globalThis as Record<string, unknown>).__piInProcessPoison).toBeUndefined();
      const observed = JSON.parse(fs.readFileSync(executedMarker, "utf8")) as { pid: number; secret: string | null };
      expect(observed.pid).not.toBe(process.pid);
      expect(observed.secret).toBeNull();
    } finally {
      vi.unstubAllEnvs();
      delete (globalThis as Record<string, unknown>).__piInProcessPoison;
    }
  });
});

describe("PiDriver.openLane — AGENTS.md packing", () => {
  it("maps SDK retry lifecycle into bounded recovery activity", () => {
    expect(mapPiSdkEvent({ type: "auto_retry_start" }, "sess_1", { sawTextDelta: false }))
      .toEqual([{ kind: "runtime_recovery", stage: "retrying", source: "pi_auto_retry" }]);
    expect(mapPiSdkEvent({ type: "auto_retry_end" }, "sess_1", { sawTextDelta: false }))
      .toEqual([{ kind: "runtime_recovery", stage: "recovered", source: "pi_auto_retry" }]);
    expect(PI_IGNORED_EVENT_TYPES).not.toContain("auto_retry_start");
    expect(PI_IGNORED_EVENT_TYPES).not.toContain("auto_retry_end");
  });

  it("accounts each assistant message_end once and releases it at the ordered turn_end", () => {
    const state = { sawTextDelta: false };
    const messageEnd = {
      type: "message_end",
      message: {
        role: "assistant",
        responseId: "resp-1",
        usage: { input: 11, output: 7, cacheRead: 3, cacheWrite: 2 },
      },
    };
    expect(mapPiSdkEvent(messageEnd, "sess_1", state)).toEqual([{
      kind: "telemetry",
      name: "token_usage",
      source: "pi_message_end",
      usage: { input: 11, output: 7, cache: 5, cacheRead: 3, cacheWrite: 2 },
    }]);
    expect(mapPiSdkEvent(messageEnd, "sess_1", state)).toEqual([]);
    expect(mapPiSdkEvent({ type: "message_end", message: { role: "toolResult" } }, "sess_1", state)).toEqual([]);
    expect(mapPiSdkEvent({ type: "turn_end", message: messageEnd.message }, "sess_1", state)).toEqual([]);
    expect(PI_IGNORED_EVENT_TYPES).not.toContain("message_end");
    expect(PI_IGNORED_EVENT_TYPES).not.toContain("turn_end");

    expect(mapPiSdkEvent({
      ...messageEnd,
      message: {
        ...messageEnd.message,
        responseId: "resp-2",
        model: "claude-sonnet-4-6",
        usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
      },
    }, "sess_1", state)).toContainEqual({
      kind: "telemetry",
      name: "token_usage",
      source: "pi_message_end",
      usage: { input: 1, output: 2, cache: 0, cacheRead: 0, cacheWrite: 0 },
      model: "claude-sonnet-4-6",
    });
  });

  it("uses a lane-local completion id when the SDK omits responseId", () => {
    const state = { sawTextDelta: false };
    expect(mapPiSdkEvent({
      type: "message_end",
      message: {
        role: "assistant",
        timestamp: 123,
        usage: { input: 4, output: 3, cacheRead: 2, cacheWrite: 1 },
      },
    }, "sess_1", state)).toEqual([{
      kind: "telemetry",
      name: "token_usage",
      source: "pi_message_end",
      usage: { input: 4, output: 3, cache: 3, cacheRead: 2, cacheWrite: 1 },
    }]);
    expect(mapPiSdkEvent({ type: "turn_end" }, "sess_1", state)).toEqual([]);
  });


  it("does not write AGENTS.md itself — the logical-session core is the single packing point", async () => {
    const deps = fakeDeps();
    const driver = new PiDriver(() => deps);

    await driver.openLane(baseCtx());

    // The adapter does not duplicate the core's instruction materialization.
    expect(fs.existsSync(path.join(tmpDir, CANONICAL_FILE))).toBe(false);

    const sessionOpts = deps.createAgentSession.mock.calls[0][0];
    expect(sessionOpts).not.toHaveProperty("standingPrompt");
  });
});

describe("PiDriver.openLane — does not fire the initial prompt itself", () => {
  it("returns without calling session.prompt — the caller (logical session) sends the first turn", async () => {
    const deps = fakeDeps();
    const driver = new PiDriver(() => deps);

    const runtimeSession = await driver.openLane(baseCtx());

    expect(deps.session.prompt).not.toHaveBeenCalled();
    expect(runtimeSession.currentSessionId).toBe("sess_1");
  });

  it("wires session.subscribe before returning, so events fired by a later prompt() call are not lost", async () => {
    const deps = fakeDeps();
    const driver = new PiDriver(() => deps);

    const runtimeSession = await driver.openLane(baseCtx());
    const received: unknown[] = [];
    runtimeSession.on("runtime_event", (e) => received.push(e));

    // Simulate the SDK emitting a text_delta while handling a prompt sent
    // later, via the subscribe callback deps.session.subscribe captured.
    const subscribeCb = deps.session.subscribe.mock.calls[0][0];
    subscribeCb({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hi" } });

    expect(received).toEqual([
      { kind: "session_init", sessionId: "sess_1", acquisition: { status: "created", evidence: "native_api" } },
      { kind: "assistant_message_delta", text: "hi" },
    ]);
  });

  it("binds terminal ownership to each prompt promise and ignores duplicate content-identical agent_end events", async () => {
    const deps = fakeDeps();
    const prompts: Array<{ resolve: () => void; promise: Promise<void> }> = [];
    deps.session.prompt.mockImplementation(() => {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => { resolve = done; });
      prompts.push({ resolve, promise });
      return promise;
    });
    const driver = new PiDriver(() => deps);
    const runtimeSession = await driver.openLane(baseCtx());
    const received: any[] = [];
    runtimeSession.on("runtime_event", (event) => received.push(event));
    const notify = deps.session.subscribe.mock.calls[0][0];

    const firstOwner = driver.beginTurn();
    await runtimeSession.send({ text: "same", mode: "idle", terminalOwner: firstOwner });
    notify({ type: "agent_end", messages: [] });
    prompts[0]!.resolve();
    await prompts[0]!.promise;
    await Promise.resolve();
    const secondOwner = driver.beginTurn();
    await runtimeSession.send({ text: "same", mode: "idle", terminalOwner: secondOwner });
    notify({ type: "agent_end", messages: [] });
    notify({ type: "agent_end", messages: [] });
    prompts[1]!.resolve();
    await prompts[1]!.promise;
    await Promise.resolve();

    expect(received.filter((event) => event.kind === "turn_end").map((event) => event.turnOwner)).toEqual([
      firstOwner,
      secondOwner,
    ]);
    expect(deps.session.prompt.mock.calls).toEqual([["same"], ["same"]]);
  });
});

describe("PiDriver persistent RuntimeLane contract", () => {
  it("keeps one vendor session across ten owned prompts, busy steer, interrupt, and stop", async () => {
    const deps = fakeDeps();
    const promptResolutions: Array<() => void> = [];
    deps.session.prompt.mockImplementation(() => new Promise<void>((resolve) => {
      promptResolutions.push(resolve);
    }));
    const driver = new PiDriver(() => deps);
    const beginTurn = vi.spyOn(driver, "beginTurn");
    const registry = createAgentDriverRegistry<BuiltinBackendSpecs>([{
      id: "pi",
      contractVersion: 2,
      capabilities: capabilitiesFor("pi"),
      createAdapter: () => driver,
    }]);
    const sdk = createAgentDriverSdkWithRegistry({
      registry,
      host: createFakeAgentDriverHost(),
    });
    const opened = await sdk.open({
      backend: "pi",
      config: { model: { kind: "default" }, provider: { kind: "default" } },
      launch: {
        workingDirectory: tmpDir,
        instructions: { format: "markdown", content: "You are Pi." },
        launchId: "pi-ten-turns",
      },
    });
    if (!opened.ok) throw new Error(opened.error.message);

    const observed: Array<{ readonly type: string; readonly commandIds?: readonly string[] }> = [];
    const collecting = (async () => {
      for await (const event of opened.session.events) observed.push(event);
    })();
    const completedCount = () => observed.filter((event) => event.type === "turn_completed").length;

    expect(await opened.session.start({ id: "root-1", kind: "user", text: "same prompt" }))
      .toMatchObject({ status: "accepted" });
    await vi.waitFor(() => expect(deps.session.prompt).toHaveBeenCalledTimes(1));
    const notify = deps.session.subscribe.mock.calls[0]![0];

    expect(await opened.session.interrupt({ requestId: "not-streaming", reason: "test" }))
      .toEqual({ status: "not_running" });
    expect(deps.session.abort).not.toHaveBeenCalled();

    deps.session.isStreaming = true;
    expect(await opened.session.send({ id: "busy", kind: "user", text: "busy steer" }))
      .toMatchObject({ status: "accepted", delivery: "steer" });
    expect(deps.session.steer).toHaveBeenCalledWith("busy steer");
    expect(await opened.session.interrupt({ requestId: "streaming", reason: "test" }))
      .toMatchObject({ status: "accepted", requestId: "streaming" });
    expect(deps.session.abort).toHaveBeenCalledTimes(1);
    deps.session.isStreaming = false;

    for (let turn = 1; turn <= 10; turn += 1) {
      if (turn > 1) {
        expect(await opened.session.send({ id: `root-${turn}`, kind: "user", text: "same prompt" }))
          .toMatchObject({ status: "accepted" });
        await vi.waitFor(() => expect(deps.session.prompt).toHaveBeenCalledTimes(turn));
      }
      notify({ type: "agent_end", messages: [] });
      notify({ type: "agent_end", messages: [] });
      await Promise.resolve();
      expect(completedCount()).toBe(turn - 1);
      promptResolutions[turn - 1]!();
      await vi.waitFor(() => expect(completedCount()).toBe(turn));
    }

    expect(deps.createAgentSession).toHaveBeenCalledTimes(1);
    expect(deps.session.prompt.mock.calls).toEqual(Array.from({ length: 10 }, () => ["same prompt"]));
    expect(deps.session.steer).toHaveBeenCalledTimes(1);
    expect(beginTurn).toHaveBeenCalledTimes(10);
    const owners = beginTurn.mock.results.map((result) => result.value);
    expect(new Set(owners).size).toBe(10);
    expect(observed.flatMap((event) => event.type === "turn_completed" ? [event.commandIds] : []))
      .toEqual([
        ["root-1", "busy"],
        ...Array.from({ length: 9 }, (_, index) => [`root-${index + 2}`]),
      ]);

    expect(await opened.session.stop({ reason: "shutdown", forceAfterMs: 25 }))
      .toMatchObject({ status: "accepted" });
    await opened.session.closed;
    await collecting;
    expect(deps.session.dispose).toHaveBeenCalledTimes(1);
    expect(deps.session.abort).toHaveBeenCalledTimes(1);
  });
});

describe("Pi SDK event-family coverage", () => {
  it("maps every supported family and explicitly no-ops every known unsupported family", () => {
    const state = { sawTextDelta: false };
    const supported = [
      { input: { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "t" } }, kind: "assistant_reasoning_delta" },
      { input: { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "x" } }, kind: "assistant_message_delta" },
      { input: { type: "message_update", assistantMessageEvent: { type: "text_end", content: "x" } }, kind: "assistant_message_completed" },
      { input: { type: "message_update", assistantMessageEvent: { type: "error", error: { errorMessage: "e" } } }, kind: "error" },
      { input: { type: "tool_execution_start", toolName: "bash", args: {} }, kind: "tool_call" },
      { input: { type: "tool_execution_end", toolName: "bash" }, kind: "tool_output" },
      { input: { type: "compaction_start" }, kind: "compaction_started" },
      { input: { type: "compaction_end" }, kind: "compaction_finished" },
    ];
    for (const item of supported) {
      expect(mapPiSdkEvent(item.input, "session", state)[0]?.kind).toBe(item.kind);
    }
    expect(mapPiSdkEvent({
      type: "message_update",
      assistantMessageEvent: { type: "error", error: { errorMessage: "provider failed" } },
    }, "session", state)).toEqual([{
      kind: "error",
      code: "pi.message_error",
      message: "provider failed",
    }]);
    expect(mapPiSdkEvent({
      type: "message_update",
      delta: { type: "text_end", content: "wrong outer field" },
    }, "session", state)).toEqual([]);
    for (const type of PI_IGNORED_EVENT_TYPES) {
      expect(mapPiSdkEvent({ type }, "session", state)).toEqual([]);
    }
  });
});

describe("findPiSessionFile", () => {
  it("matches an entry ending in `_${sessionId}.jsonl`", () => {
    const sessionDir = path.join(tmpDir, "sessions");
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, "2026-01-01_someone-else.jsonl"), "");
    fs.writeFileSync(path.join(sessionDir, "2026-05-01_target-id.jsonl"), "");

    expect(findPiSessionFile(sessionDir, "target-id")).toBe(
      path.join(sessionDir, "2026-05-01_target-id.jsonl"),
    );
  });

  it("returns null when no entry matches the id", () => {
    const sessionDir = path.join(tmpDir, "sessions");
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, "2026-01-01_someone-else.jsonl"), "");

    expect(findPiSessionFile(sessionDir, "target-id")).toBeNull();
  });

  it("returns null when the session directory is unreadable / missing", () => {
    expect(findPiSessionFile(path.join(tmpDir, "does-not-exist"), "target-id")).toBeNull();
  });
});

describe("resolvePiSdkVersionFromPath — globally-installed pi fallback detection", () => {
  it("finds the SDK version by following the `pi` binary's symlink up to its package.json (simulates npm/Homebrew/pnpm global installs)", () => {
    // Simulate a global install layout:
    //   <root>/lib/node_modules/@earendil-works/pi-coding-agent/{package.json,dist/cli.js}
    //   <root>/bin/pi -> ../lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js
    const pkgDir = path.join(tmpDir, "lib", "node_modules", "@earendil-works", "pi-coding-agent");
    fs.mkdirSync(path.join(pkgDir, "dist"), { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "0.80.3" }),
    );
    const entryFile = path.join(pkgDir, "dist", "cli.js");
    fs.writeFileSync(entryFile, "#!/usr/bin/env node\n");

    const binDir = path.join(tmpDir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const binPath = path.join(binDir, "pi");
    fs.symlinkSync(entryFile, binPath);

    const version = resolvePiSdkVersionFromPath({ which: (cmd) => (cmd === "pi" ? binPath : null) });
    expect(version).toBe("0.80.3");
  });

  it("returns undefined when `pi` is not on PATH", () => {
    const version = resolvePiSdkVersionFromPath({ which: () => null });
    expect(version).toBeUndefined();
  });

  it("returns undefined (does not throw) when the resolved binary isn't part of the pi-coding-agent package", () => {
    const otherDir = path.join(tmpDir, "some-other-tool");
    fs.mkdirSync(otherDir, { recursive: true });
    fs.writeFileSync(path.join(otherDir, "package.json"), JSON.stringify({ name: "unrelated-tool", version: "1.0.0" }));
    const binPath = path.join(otherDir, "pi");
    fs.writeFileSync(binPath, "#!/usr/bin/env node\n");

    const version = resolvePiSdkVersionFromPath({ which: (cmd) => (cmd === "pi" ? binPath : null) });
    expect(version).toBeUndefined();
  });

  it("returns undefined (does not throw) when the resolved path doesn't exist on disk", () => {
    const version = resolvePiSdkVersionFromPath({ which: () => path.join(tmpDir, "nonexistent", "pi") });
    expect(version).toBeUndefined();
  });

  // Regression test: on Windows, npm writes the `.cmd` shim as a real file
  // directly in the global prefix root (e.g. `%AppData%\npm`) — NOT a
  // symlink into the package like POSIX — so `realpathSync` never walks us
  // inside it. The package instead sits in a SIBLING `node_modules` folder
  // at that same level, never an ancestor of the shim's own directory.
  it("finds the SDK version via a sibling node_modules dir (simulates a Windows npm global install, where the shim is a real file next to node_modules, not a symlink into it)", () => {
    // Simulate: %AppData%\npm\pi.cmd (a real file, not a symlink) and
    //           %AppData%\npm\node_modules\@earendil-works\pi-coding-agent\
    const npmRoot = path.join(tmpDir, "AppData", "npm");
    const pkgDir = path.join(npmRoot, "node_modules", "@earendil-works", "pi-coding-agent");
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "0.90.1" }),
    );
    const binPath = path.join(npmRoot, "pi.cmd");
    fs.writeFileSync(binPath, "@echo off\r\n"); // a real file, not a symlink

    const version = resolvePiSdkVersionFromPath({ which: (cmd) => (cmd === "pi" ? binPath : null) });
    expect(version).toBe("0.90.1");
  });

  it("resolvePiSdkPackageDir returns the sibling package dir itself, not the shim's own directory", () => {
    const npmRoot = path.join(tmpDir, "AppData", "npm");
    const pkgDir = path.join(npmRoot, "node_modules", "@earendil-works", "pi-coding-agent");
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "0.90.1" }));
    const binPath = path.join(npmRoot, "pi.cmd");
    fs.writeFileSync(binPath, "@echo off\r\n");

    const dir = resolvePiSdkPackageDir({ which: (cmd) => (cmd === "pi" ? binPath : null) });
    // Compare via realpath — on macOS, tmpdir() itself sits behind a
    // `/var` -> `/private/var` symlink unrelated to the thing under test.
    expect(dir && fs.realpathSync(dir)).toBe(fs.realpathSync(pkgDir));
  });

  it("readPiSdkVersion reads updated package.json from disk instead of stale require.cache", () => {
    const pkgDir = path.join(tmpDir, "node_modules", "@earendil-works", "pi-coding-agent");
    fs.mkdirSync(pkgDir, { recursive: true });
    const pkgJsonPath = path.join(pkgDir, "package.json");
    const entryPath = path.join(tmpDir, "entry.js");
    fs.writeFileSync(entryPath, "");
    fs.writeFileSync(
      pkgJsonPath,
      JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "0.80.3" }),
    );

    expect(readPiSdkVersion(entryPath)).toBe("0.80.3");

    fs.writeFileSync(
      pkgJsonPath,
      JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "0.81.0" }),
    );
    expect(readPiSdkVersion(entryPath)).toBe("0.81.0");
  });
});
