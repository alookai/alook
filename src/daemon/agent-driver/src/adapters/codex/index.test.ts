import { beforeEach, describe, it, expect, vi } from "vitest";
import { EventEmitter } from "events";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { CodexDriver } from "./index.js";
import { RUNTIME_MODEL_CATALOG_MAX } from "../../internal/model-catalog.js";
import type { AdapterLaunchContext } from "../../internal/adapter.js";
import { fakeLaunchContext, fakePrepared } from "../../testing/adapter-fixture.js";

const runtimeMocks = vi.hoisted(() => ({
  spawnAgentProcess: vi.fn(),
  killProcessTree: vi.fn(async () => {}),
  resolveCodexCommand: vi.fn((command?: string): string | undefined => command?.trim() || "/usr/local/bin/codex"),
  probeCliRuntime: vi.fn(async (): Promise<
    | { status: "healthy"; version: string }
    | { status: "unhealthy"; lastError: string }
  > => ({ status: "healthy", version: "0.test" })),
}));

vi.mock("./command.js", () => ({ resolveCodexCommand: runtimeMocks.resolveCodexCommand }));

vi.mock("../../internal/kill-tree.js", async () => {
  const actual = await vi.importActual<typeof import("../../internal/kill-tree.js")>("../../internal/kill-tree.js");
  return {
    ...actual,
    spawnAgentProcess: runtimeMocks.spawnAgentProcess,
    killProcessTree: runtimeMocks.killProcessTree,
  };
});

vi.mock("../../internal/probe.js", async () => {
  const actual = await vi.importActual<typeof import("../../internal/probe.js")>("../../internal/probe.js");
  return { ...actual, probeCliRuntime: runtimeMocks.probeCliRuntime, probeCliRuntimeAsync: runtimeMocks.probeCliRuntime };
});

function simpleProcess() {
  const proc = new EventEmitter() as EventEmitter & {
    stdin: { write: ReturnType<typeof vi.fn> };
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    kill: ReturnType<typeof vi.fn>;
  };
  proc.stdin = { write: vi.fn() };
  proc.exitCode = null;
  proc.signalCode = null;
  proc.kill = vi.fn(() => true);
  return proc;
}

beforeEach(() => {
  runtimeMocks.spawnAgentProcess.mockReset();
  runtimeMocks.spawnAgentProcess.mockImplementation(simpleProcess);
  runtimeMocks.killProcessTree.mockClear();
  runtimeMocks.resolveCodexCommand.mockReset();
  runtimeMocks.resolveCodexCommand.mockImplementation((command?: string): string | undefined => command?.trim() || "/usr/local/bin/codex");
  runtimeMocks.probeCliRuntime.mockClear();
  runtimeMocks.probeCliRuntime.mockResolvedValue({ status: "healthy", version: "0.test" });
});

function mkTmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "codex-test-"));
}

function baseCtx(): AdapterLaunchContext {
  const tmp = mkTmp();
  return fakeLaunchContext("codex-cli", tmp, {
    standingPrompt: "You are Codex.",
    prompt: "hi",
  });
}

function rpcWrites(proc: unknown, method?: string): Array<Record<string, any>> {
  const stdin = (proc as { stdin: { write: ReturnType<typeof vi.fn> } }).stdin;
  const parsed = stdin.write.mock.calls.map((c) => JSON.parse((c[0] as string).trim()) as Record<string, any>);
  return method ? parsed.filter((message) => message.method === method) : parsed;
}

async function spawnReadyCodex(
  threadId?: string,
  ctxOverrides: Partial<AdapterLaunchContext> = {},
) {
  const driver = new CodexDriver();
  const { process: proc } = await driver.spawn({ ...baseCtx(), ...ctxOverrides });
  await Promise.resolve();
  if (threadId) driver.normalizeLine(threadStartResult(threadId));
  return { driver, proc };
}

async function withFakeTimers(fn: () => Promise<void>): Promise<void> {
  vi.useFakeTimers();
  try {
    await fn();
  } finally {
    vi.useRealTimers();
  }
}

function probingProcess(
  respond: (request: Record<string, any>) => Record<string, unknown>,
) {
  const proc = simpleProcess() as ReturnType<typeof simpleProcess> & {
    stdout: EventEmitter;
    pid?: number;
  };
  proc.stdout = new EventEmitter();
  proc.stdin.write = vi.fn((line: string) => {
    const request = JSON.parse(line.trim()) as Record<string, any>;
    queueMicrotask(() => {
      proc.stdout.emit("data", Buffer.from(`${JSON.stringify(respond(request))}\n`));
    });
    return true;
  });
  return proc;
}

describe("CodexDriver reasoning catalog probe", () => {
  it.each(["codex-app", "codex-cli"] as const)("uses the resolved %s binary for the version probe, catalog, and session launch", async (backend) => {
    const command = "/Applications/Codex.app/Contents/Resources/codex";
    runtimeMocks.resolveCodexCommand.mockReturnValue(command);
    const catalog = probingProcess((request) => ({
      jsonrpc: "2.0", id: request.id,
      result: request.method === "model/list" ? { data: [{ id: "native-model" }], nextCursor: null } : {},
    }));
    runtimeMocks.spawnAgentProcess.mockReturnValueOnce(catalog);
    const driver = new CodexDriver(backend);
    expect(await driver.probe()).toMatchObject({ status: "healthy", reasoning: { models: [{ id: "native-model" }] } });
    expect(runtimeMocks.probeCliRuntime).toHaveBeenCalledWith("codex", {}, command);
    expect(runtimeMocks.spawnAgentProcess).toHaveBeenNthCalledWith(1, command, ["app-server", "--listen", "stdio://"], expect.any(Object));
    await driver.spawn(baseCtx());
    expect(runtimeMocks.spawnAgentProcess).toHaveBeenNthCalledWith(2, command, ["app-server", "--listen", "stdio://"], expect.any(Object));
  });


  it("checks installation without starting the catalog app-server", async () => {
    runtimeMocks.probeCliRuntime.mockResolvedValueOnce({ status: "healthy", version: "1.2.3" });
    expect(await new CodexDriver().probe(undefined, false)).toEqual({ status: "healthy", version: "1.2.3" });
    expect(runtimeMocks.spawnAgentProcess).not.toHaveBeenCalled();
  });

  it("keeps an unhealthy CLI result unchanged without starting app-server", async () => {
    runtimeMocks.probeCliRuntime.mockResolvedValueOnce({
      status: "unhealthy",
      lastError: "missing",
    });

    await expect(new CodexDriver().probe()).resolves.toEqual({
      status: "unhealthy",
      lastError: "missing",
    });
    expect(runtimeMocks.spawnAgentProcess).not.toHaveBeenCalled();
  });

  it("keeps Codex healthy when the catalog process cannot spawn", async () => {
    runtimeMocks.spawnAgentProcess.mockImplementationOnce(() => {
      throw new Error("catalog spawn failed");
    });

    await expect(new CodexDriver().probe()).resolves.toEqual({
      status: "healthy",
      version: "0.test",
      reasoning: undefined,
      modelDiscoveryError: {
        reason: "spawn_error",
        code: "codex_model_probe_spawn_error",
        message: "Model discovery command could not be started.",
      },
    });
  });

  it("initializes, pages model/list, preserves reported options, and tears down", async () => {
    const proc = probingProcess((request) => {
      if (request.method === "initialize") return { jsonrpc: "2.0", id: request.id, result: {} };
      if (request.params.cursor === "next") {
        return {
          jsonrpc: "2.0",
          id: request.id,
          result: {
            data: [{
              id: "gpt-5.1",
              isDefault: true,
              supportedReasoningEfforts: [
                { reasoningEffort: "xhigh", description: "Deeper reasoning" },
                { reasoningEffort: "future_level" },
              ],
              defaultReasoningEffort: "xhigh",
            }],
            nextCursor: null,
          },
        };
      }
      return {
        jsonrpc: "2.0",
        id: request.id,
        result: {
          data: [{
            id: "gpt-5",
            supportedReasoningEfforts: [
              null,
              { reasoningEffort: "minimal", description: "Fast" },
              { reasoningEffort: "minimal", description: "duplicate" },
              { reasoningEffort: "bad effort" },
            ],
            defaultReasoningEffort: "minimal",
          }, null, { id: "", supportedReasoningEfforts: [] }],
          nextCursor: "next",
        },
      };
    });
    runtimeMocks.spawnAgentProcess.mockReturnValueOnce(proc as never);

    await expect(new CodexDriver().probe()).resolves.toEqual({
      status: "healthy",
      version: "0.test",
      reasoning: {
        updateMode: "live_next_turn",
        defaultModelId: "gpt-5.1",
        models: [
          {
            id: "gpt-5",
            supportedReasoningEfforts: [{ value: "minimal", description: "Fast" }],
            defaultReasoningEffort: "minimal",
          },
          {
            id: "gpt-5.1",
            supportedReasoningEfforts: [
              { value: "xhigh", description: "Deeper reasoning" },
              { value: "future_level" },
            ],
            defaultReasoningEffort: "xhigh",
          },
        ],
      },
    });

    const requests = rpcWrites(proc);
    expect(requests.map((request) => request.method)).toEqual(["initialize", "model/list", "model/list"]);
    expect(requests[2]!.params.cursor).toBe("next");
    expect(proc.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("keeps Codex healthy when model/list is unavailable", async () => {
    const proc = probingProcess((request) => request.method === "initialize"
      ? { jsonrpc: "2.0", id: request.id, result: {} }
      : { jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "Method not found" } });
    runtimeMocks.spawnAgentProcess.mockReturnValueOnce(proc as never);

    await expect(new CodexDriver().probe()).resolves.toEqual({
      status: "healthy",
      version: "0.test",
      reasoning: undefined,
      modelDiscoveryError: {
        reason: "protocol_error",
        code: "codex_model_probe_protocol_error",
        message: "Model discovery received an invalid runtime response.",
      },
    });
    expect(proc.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("normalizes missing option arrays and non-string catalog fields", async () => {
    const proc = probingProcess((request) => request.method === "initialize"
      ? { jsonrpc: "2.0", id: request.id, result: {} }
      : {
          jsonrpc: "2.0",
          id: request.id,
          result: {
            data: [
              { id: 42, supportedReasoningEfforts: [] },
              {
                id: "gpt-minimal",
                supportedReasoningEfforts: "not-an-array",
                defaultReasoningEffort: 42,
              },
              {
                id: "gpt-options",
                supportedReasoningEfforts: [
                  { reasoningEffort: 42 },
                  { reasoningEffort: "high", description: "" },
                ],
              },
            ],
            nextCursor: null,
          },
        });
    runtimeMocks.spawnAgentProcess.mockReturnValueOnce(proc as never);

    await expect(new CodexDriver().probe()).resolves.toMatchObject({
      reasoning: {
        models: [
          { id: "gpt-minimal", supportedReasoningEfforts: [] },
          { id: "gpt-options", supportedReasoningEfforts: [{ value: "high" }] },
        ],
      },
    });
  });

  it("treats a non-array model/list data field as an unavailable catalog", async () => {
    const proc = probingProcess((request) => request.method === "initialize"
      ? { jsonrpc: "2.0", id: request.id, result: {} }
      : { jsonrpc: "2.0", id: request.id, result: { data: "invalid", nextCursor: null } });
    runtimeMocks.spawnAgentProcess.mockReturnValueOnce(proc as never);

    await expect(new CodexDriver().probe()).resolves.toMatchObject({ reasoning: undefined });
  });

  it("ignores malformed and unrelated lines before consuming the catalog response", async () => {
    const proc = probingProcess(() => ({ jsonrpc: "2.0", id: -1, result: {} }));
    proc.stdin.write = vi.fn((line: string) => {
      const request = JSON.parse(line.trim()) as Record<string, any>;
      queueMicrotask(() => {
        proc.stdout.emit("data", Buffer.from("not-json\n"));
        proc.stdout.emit("data", Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id: -1, result: {} })}\n`));
        proc.stdout.emit("data", Buffer.from(`${JSON.stringify(
          request.method === "initialize"
            ? { jsonrpc: "2.0", id: request.id, result: {} }
            : { jsonrpc: "2.0", id: request.id, result: { data: [], nextCursor: null } },
        )}\n`));
      });
      return true;
    });
    runtimeMocks.spawnAgentProcess.mockReturnValueOnce(proc as never);

    await expect(new CodexDriver().probe()).resolves.toMatchObject({
      status: "healthy",
      reasoning: undefined,
      modelDiscoveryError: {
        reason: "parse_empty",
        code: "codex_model_catalog_empty",
      },
    });
  });

  it.each([false, true])("handles the exact catalog bound across distinct pages (hasNext=%s)", async (hasNext) => {
    const models = Array.from({ length: RUNTIME_MODEL_CATALOG_MAX }, (_, index) => ({
      id: `gpt-model-${index}`,
      supportedReasoningEfforts: [],
    }));
    const cursors: unknown[] = [];
    const proc = probingProcess((request) => {
      if (request.method === "initialize") return { jsonrpc: "2.0", id: request.id, result: {} };
      cursors.push(request.params.cursor);
      const page = request.params.cursor ? Number(request.params.cursor) : 0;
      const end = Math.min((page + 1) * 100, models.length);
      return { jsonrpc: "2.0", id: request.id, result: {
        data: models.slice(page * 100, end),
        nextCursor: end < models.length || hasNext ? String(page + 1) : null,
      } };
    });
    runtimeMocks.spawnAgentProcess.mockReturnValueOnce(proc as never);

    const result = await new CodexDriver().probe();
    expect(result.status).toBe("healthy");
    expect(result.reasoning?.models.map((model) => model.id)).toEqual(models.map((model) => model.id));
    expect(proc.kill).toHaveBeenCalledTimes(1);
    expect(cursors).toEqual([undefined, ...Array.from({ length: 10 }, (_, index) => String(index + 1))]);
  });

  it("retains the first1024 models across distinct pages", async () => {
    const models = Array.from({ length: RUNTIME_MODEL_CATALOG_MAX + 1 }, (_, index) => ({
      id: `gpt-model-${index}`,
      supportedReasoningEfforts: [],
    }));
    const proc = probingProcess((request) => {
      if (request.method === "initialize") return { jsonrpc: "2.0", id: request.id, result: {} };
      const page = request.params.cursor ? Number(request.params.cursor) : 0;
      const end = Math.min((page + 1) * 100, models.length);
      return { jsonrpc: "2.0", id: request.id, result: {
        data: models.slice(page * 100, end), nextCursor: end < models.length ? String(page + 1) : null,
      } };
    });
    runtimeMocks.spawnAgentProcess.mockReturnValueOnce(proc as never);
    const result = await new CodexDriver().probe();
    expect(result.reasoning?.models.map((model) => model.id)).toEqual(models.slice(0, RUNTIME_MODEL_CATALOG_MAX).map((model) => model.id));
  });

  it("truncates an oversized native page to the first1024 models", async () => {
    const models = Array.from({ length: RUNTIME_MODEL_CATALOG_MAX + 1 }, (_, index) => ({
      id: `gpt-model-${index}`,
      supportedReasoningEfforts: [],
    }));
    const proc = probingProcess((request) => request.method === "initialize"
      ? { jsonrpc: "2.0", id: request.id, result: {} }
      : { jsonrpc: "2.0", id: request.id, result: { data: [null, { id: "invalid model" }, models[0], ...models], nextCursor: null } });
    runtimeMocks.spawnAgentProcess.mockReturnValueOnce(proc as never);
    const result = await new CodexDriver().probe();
    expect(result.reasoning?.models.map((model) => model.id)).toEqual(models.slice(0, RUNTIME_MODEL_CATALOG_MAX).map((model) => model.id));
  });

  it("returns no catalog when app-server output exceeds the byte bound", async () => {
    const proc = probingProcess(() => ({ jsonrpc: "2.0", id: -1, result: {} }));
    proc.stdin.write = vi.fn((line: string) => {
      const request = JSON.parse(line.trim()) as Record<string, any>;
      queueMicrotask(() => {
        if (request.method === "initialize") {
          proc.stdout.emit("data", Buffer.from(`${JSON.stringify({ id: request.id, result: {} })}\n`));
        } else {
          proc.stdout.emit("data", Buffer.alloc(1024 * 1024 + 1, "x"));
        }
      });
      return true;
    });
    runtimeMocks.spawnAgentProcess.mockReturnValueOnce(proc as never);

    await expect(new CodexDriver().probe()).resolves.toMatchObject({
      reasoning: undefined,
      modelDiscoveryError: {
        reason: "output_limit",
        code: "codex_model_probe_output_limit",
      },
    });
  });

  it("treats initialize rejection as an unavailable catalog", async () => {
    const proc = probingProcess((request) => ({
      jsonrpc: "2.0",
      id: request.id,
      error: { code: -32000, message: "initialize rejected" },
    }));
    runtimeMocks.spawnAgentProcess.mockReturnValueOnce(proc as never);

    await expect(new CodexDriver().probe()).resolves.toMatchObject({
      status: "healthy",
      reasoning: undefined,
      modelDiscoveryError: {
        reason: "protocol_error",
        code: "codex_model_probe_protocol_error",
      },
    });
  });

  it.each(["codex-app", "codex-cli"] as const)("accepts a native catalog arriving after five seconds for %s", (backend) => withFakeTimers(async () => {
    runtimeMocks.resolveCodexCommand.mockReturnValueOnce("/selected/codex");
    const proc = probingProcess(() => ({ id: -1 }));
    proc.stdin.write = vi.fn((line: string) => {
      const request = JSON.parse(line.trim()) as { id: number; method: string };
      setTimeout(() => proc.stdout.emit("data", Buffer.from(JSON.stringify({ id: request.id,
        result: request.method === "initialize" ? {} : { data: [{ id: "native-model", supportedReasoningEfforts: [] }], nextCursor: null },
      }) + "\n")), request.method === "initialize" ? 0 : 5_200);
      return true;
    });
    runtimeMocks.spawnAgentProcess.mockReturnValueOnce(proc as never);
    const pending = new CodexDriver(backend).probe();
    await vi.advanceTimersByTimeAsync(5_201);
    await expect(pending).resolves.toMatchObject({ status: "healthy", reasoning: { models: [{ id: "native-model" }] } });
    expect(proc.kill).toHaveBeenCalledOnce();
  }));

  it.each([
    ["darwin", 12_000],
    ["win32", 30_000],
  ] as const)(
    "times out a silent catalog process on %s after %dms",
    (platform, timeoutMs) => withFakeTimers(async () => {
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    try {
      const proc = simpleProcess() as ReturnType<typeof simpleProcess> & { stdout: EventEmitter };
      proc.stdout = new EventEmitter();
      runtimeMocks.spawnAgentProcess.mockReturnValueOnce(proc as never);

      let settled = false;
      const pending = new CodexDriver().probe().then((result) => {
        settled = true;
        return result;
      });
      await vi.advanceTimersByTimeAsync(timeoutMs - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      await expect(pending).resolves.toMatchObject({
        status: "healthy",
        reasoning: undefined,
        modelDiscoveryError: {
          reason: "timeout",
          code: "codex_model_probe_timeout",
        },
      });
      expect(proc.kill).toHaveBeenCalledOnce();
    } finally {
      platformSpy.mockRestore();
    }
  }));

  it("settles only once when catalog process error and exit race", async () => {
    const proc = simpleProcess() as ReturnType<typeof simpleProcess> & { stdout: EventEmitter; pid: number };
    proc.stdout = new EventEmitter();
    proc.pid = 42_424;
    runtimeMocks.killProcessTree.mockRejectedValueOnce(new Error("already exited"));
    runtimeMocks.spawnAgentProcess.mockReturnValueOnce(proc as never);

    const pending = new CodexDriver().probe();
    await vi.waitFor(() => expect(runtimeMocks.spawnAgentProcess).toHaveBeenCalledOnce());
    proc.emit("error", new Error("catalog failed"));
    proc.emit("exit", 1, null);

    await expect(pending).resolves.toMatchObject({ status: "healthy", reasoning: undefined });
    expect(runtimeMocks.killProcessTree).toHaveBeenCalledWith(42_424, { graceMs: 250 });
  });
});

describe("CodexDriver initialize payload", () => {
  it("sends alook-daemon identity via clientInfo (matches Codex's schema)", async () => {
    const { proc } = await spawnReadyCodex();
    const initPayload = rpcWrites(proc)[0]!;

    expect(initPayload.jsonrpc).toBe("2.0");
    expect(initPayload.method).toBe("initialize");
    expect(initPayload.params.clientInfo).toEqual({ name: "alook-agent-driver", version: "0.1.14" });
  });

  it("passes an explicit effort on fresh launch and omits Default", async () => {
    const { proc: explicitProc } = await spawnReadyCodex(undefined, {
      config: { runtimeConfig: { model: { kind: "default" }, mode: "default", reasoningEffort: "ultra" } },
    });
    expect(rpcWrites(explicitProc, "thread/start")[0]!.params.config.model_reasoning_effort).toBe("ultra");

    const { proc: defaultProc } = await spawnReadyCodex(undefined, {
      config: { runtimeConfig: { model: { kind: "default" }, mode: "default" } },
    });
    expect(rpcWrites(defaultProc, "thread/start")[0]!.params.config.model_reasoning_effort).toBeUndefined();
  });

  it.each(["codex-cli", "codex-app"] as const)(
    "protects Alook-injected env vars via thread/start and thread/resume config for %s without leaking base secrets",
    async (backend) => {
      const codexHome = mkTmp();
      const wd = mkTmp();
      const prepared = {
        ...fakePrepared({
          base: { CODEX_HOME: codexHome, PATH: "/usr/bin", MY_SECRET_KEY: "top-secret", ALOOK_PROXY_CONFIG: "/leaked.json" },
          identityProtected: { GIT_AUTHOR_NAME: "Claudette" },
          platformProtected: { ALOOK_CLI: "/opt/alook", ALOOK_ID: "bot_1" },
          runtimeProtected: { ALOOK_AGENT_ID: "bot_1" },
          networkProtected: { NO_PROXY: "127.0.0.1,localhost" },
          credentialSensitive: {
            ALOOK_PROXY_URL: "http://127.0.0.1:8787/proxy",
            ALOOK_PROXY_TOKEN_FILE: "/tmp/vch_1",
          },
        }),
        executablePath: "/opt/alook",
      };
      const expectedCli = process.platform === "win32"
        ? path.join(wd, ".alook", "bin", "alook.cmd").replaceAll("\\", "/")
        : path.join(wd, ".alook", "bin", "alook");

      const startDriver = new CodexDriver(backend);
      const { process: startProc } = await startDriver.spawn(fakeLaunchContext(backend, wd, { prepared }));
      await Promise.resolve();
      const startConfig = rpcWrites(startProc, "thread/start")[0]!.params.config as Record<string, unknown>;
      expect(startConfig["shell_environment_policy.set.ALOOK_CLI"]).toBe(expectedCli);
      expect(startConfig["shell_environment_policy.set.ALOOK_PROXY_URL"]).toBeUndefined();
      expect(startConfig["shell_environment_policy.set.ALOOK_PROXY_TOKEN_FILE"]).toBeUndefined();
      expect(startConfig["shell_environment_policy.set.ALOOK_PROXY_CONFIG"]).toBeUndefined();
      expect(startConfig["shell_environment_policy.set.GIT_AUTHOR_NAME"]).toBe("Claudette");
      expect(startConfig["shell_environment_policy.set.NO_PROXY"]).toBe("127.0.0.1,localhost");
      expect(startConfig["shell_environment_policy.set.PATH"]).toContain("/usr/bin");
      expect(startConfig["shell_environment_policy.set.MY_SECRET_KEY"]).toBeUndefined();
      expect(startConfig["shell_environment_policy.include_only"]).toBeUndefined();

      const resumeDriver = new CodexDriver(backend);
      const { process: resumeProc } = await resumeDriver.spawn(
        fakeLaunchContext(backend, wd, { prepared, config: { sessionId: "th_prev" } }),
      );
      await Promise.resolve();
      const resumeConfig = rpcWrites(resumeProc, "thread/resume")[0]!.params.config as Record<string, unknown>;
      expect(resumeConfig["shell_environment_policy.set.ALOOK_CLI"]).toBe(expectedCli);
      expect(resumeConfig["shell_environment_policy.set.ALOOK_PROXY_URL"]).toBeUndefined();
      expect(resumeConfig["shell_environment_policy.set.ALOOK_PROXY_TOKEN_FILE"]).toBeUndefined();
      expect(resumeConfig["shell_environment_policy.set.ALOOK_PROXY_CONFIG"]).toBeUndefined();
      expect(resumeConfig["shell_environment_policy.set.MY_SECRET_KEY"]).toBeUndefined();
    },
  );

  it.each([
    {
      label: "table section with multi-line array and comments",
      toml: `[shell_environment_policy]\ninherit = "core"\ninclude_only = [\n  "PATH", # keep path\n  'HOME',\n  "USER_CUSTOM_VAR",\n]\n[other]\ninclude_only = ["WRONG"]\n`,
      expectedUser: ["PATH", "HOME", "USER_CUSTOM_VAR"],
    },
    {
      label: "top-level dotted key",
      toml: `shell_environment_policy.include_only = ["PATH", "HOME"]\n`,
      expectedUser: ["PATH", "HOME"],
    },
    {
      label: "top-level inline table",
      toml: `shell_environment_policy = { inherit = "none", include_only = ["PATH", "USER_CUSTOM_VAR"] }\n`,
      expectedUser: ["PATH", "USER_CUSTOM_VAR"],
    },
    {
      label: "nested inline table with set block",
      toml: `shell_environment_policy = { set = { FOO = "bar" }, include_only = ["PATH", "HOME"] }\n`,
      expectedUser: ["PATH", "HOME"],
    },
    {
      label: "nested inline table with quoted closing braces and inner include_only",
      toml: `shell_environment_policy = { set = { FOO = "a}b\\"c", BAR = 'x}y', include_only = ["WRONG"] }, include_only = ["PATH", "HOME"] }\n`,
      expectedUser: ["PATH", "HOME"],
    },
  ])("merges Alook keys into shell_environment_policy.include_only for $label without leaking secrets", async ({ toml, expectedUser }) => {
    const codexHome = mkTmp();
    const wd = mkTmp();
    fs.writeFileSync(path.join(codexHome, "config.toml"), toml);
    const { proc } = await spawnReadyCodex(undefined, {
      workingDirectory: wd,
      prepared: {
        ...fakePrepared({
          base: { CODEX_HOME: codexHome, MY_SECRET_KEY: "hidden" },
          platformProtected: { ALOOK_CLI: "/opt/alook" },
          credentialSensitive: {
            ALOOK_PROXY_URL: "http://127.0.0.1:8787/proxy",
            ALOOK_PROXY_TOKEN_FILE: "/tmp/vch_1",
          },
        }),
        executablePath: "/opt/alook",
      },
    });
    const config = rpcWrites(proc, "thread/start")[0]!.params.config as Record<string, unknown>;
    const includeOnly = config["shell_environment_policy.include_only"] as string[];
    expect(includeOnly).toEqual(expect.arrayContaining([
      ...expectedUser,
      "ALOOK_CLI",
      "PATH",
    ]));
    expect(includeOnly).not.toContain("ALOOK_PROXY_URL");
    expect(includeOnly).not.toContain("ALOOK_PROXY_TOKEN_FILE");
    expect(includeOnly).not.toContain("ALOOK_PROXY_CONFIG");
    expect(includeOnly).not.toContain("WRONG");
    expect(includeOnly).not.toContain("MY_SECRET_KEY");
  });

  it("omits shell_environment_policy.include_only when config.toml has empty or unrelated include_only", async () => {
    const codexHome = mkTmp();
    const wd = mkTmp();
    fs.writeFileSync(
      path.join(codexHome, "config.toml"),
      `[shell_environment_policy]\ninherit = "core"\ninclude_only = []\n\n[[unrelated_entries]]\ninclude_only = ["SHOULD_NOT_APPLY"]\n`,
    );
    const { proc } = await spawnReadyCodex(undefined, {
      workingDirectory: wd,
      prepared: fakePrepared({
        base: { CODEX_HOME: codexHome },
        platformProtected: { ALOOK_CLI: "/opt/alook" },
      }),
    });
    const config = rpcWrites(proc, "thread/start")[0]!.params.config as Record<string, unknown>;
    expect(config["shell_environment_policy.set.ALOOK_CLI"]).toBe("/opt/alook");
    expect(config["shell_environment_policy.include_only"]).toBeUndefined();
  });

  it("skips invalid or dotted env keys when building shell_environment_policy overrides", async () => {
    const codexHome = mkTmp();
    const wd = mkTmp();
    fs.writeFileSync(
      path.join(codexHome, "config.toml"),
      `[shell_environment_policy]\ninclude_only = ["PATH"]\n`,
    );
    const { proc } = await spawnReadyCodex(undefined, {
      workingDirectory: wd,
      prepared: fakePrepared({
        base: { CODEX_HOME: codexHome },
        platformProtected: {
          ALOOK_CLI: "/opt/alook",
          "BAD.KEY": "nope",
          "BAD-KEY": "nope",
          "1LEADING": "nope",
        },
      }),
    });
    const config = rpcWrites(proc, "thread/start")[0]!.params.config as Record<string, unknown>;
    expect(config["shell_environment_policy.set.ALOOK_CLI"]).toBe("/opt/alook");
    expect(config["shell_environment_policy.set.BAD.KEY"]).toBeUndefined();
    expect(config["shell_environment_policy.set.BAD-KEY"]).toBeUndefined();
    expect(config["shell_environment_policy.set.1LEADING"]).toBeUndefined();
    const includeOnly = config["shell_environment_policy.include_only"] as string[];
    expect(includeOnly).toContain("ALOOK_CLI");
    expect(includeOnly).not.toContain("BAD.KEY");
    expect(includeOnly).not.toContain("BAD-KEY");
    expect(includeOnly).not.toContain("1LEADING");
  });

  it("reads the account before requesting its quota snapshot", async () => {
    const { driver, proc } = await spawnReadyCodex();

    const accountRead = rpcWrites(proc, "account/read")[0];
    expect(accountRead).toBeDefined();
    expect(rpcWrites(proc, "account/rateLimits/read")).toHaveLength(0);

    driver.normalizeLine(JSON.stringify({
      jsonrpc: "2.0",
      id: accountRead!.id,
      result: { account: { type: "chatgpt", email: "user@example.com", planType: "pro" } },
    }));

    expect(rpcWrites(proc, "account/rateLimits/read")).toHaveLength(1);
  });
});

// The `thread/start` (or resume) RESULT line carries the new thread id and is
// what the normalizer adopts as the session — feeding it to normalizeLine is what
// triggers the deferred initial-prompt delivery.
function threadStartResult(threadId: string): string {
  return JSON.stringify({ jsonrpc: "2.0", id: 2, result: { thread: { id: threadId } } });
}
// The `thread/started` NOTIFICATION — Codex emits this too, so normalizeLine sees a
// SECOND session_init for the same thread.
function threadStartedNotif(threadId: string): string {
  return JSON.stringify({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: threadId } } });
}

describe("CodexDriver initial-prompt delivery", () => {
  it("submits the initial prompt as a turn/start once the thread id is adopted", async () => {
    const { driver, proc } = await spawnReadyCodex();

    // Before the thread is adopted, no turn/start yet — only the handshake.
    expect(rpcWrites(proc, "turn/start")).toHaveLength(0);

    // Feed the thread/start result → thread adopted → prompt delivered.
    driver.normalizeLine(threadStartResult("th_abc"));

    const turns = rpcWrites(proc, "turn/start");
    expect(turns).toHaveLength(1);
    expect(turns[0]!.params.threadId).toBe("th_abc");
    expect(turns[0]!.params.input).toEqual([{ type: "text", text: "hi" }]);
  });

  it("delivers the prompt exactly once despite the double session_init (result + thread/started)", async () => {
    const { driver, proc } = await spawnReadyCodex("th_abc");
    driver.normalizeLine(threadStartedNotif("th_abc")); // session_init #2 (same thread)

    expect(rpcWrites(proc, "turn/start")).toHaveLength(1);
  });

  it("resumes without returning history and delivers the prompt once on the original thread", async () => {
    const { driver, proc } = await spawnReadyCodex(undefined, { config: { sessionId: "th_prior" } });

    expect(rpcWrites(proc, "thread/resume")).toEqual([
      expect.objectContaining({ params: expect.objectContaining({ threadId: "th_prior", excludeTurns: true }) }),
    ]);
    expect(rpcWrites(proc, "thread/start")).toHaveLength(0);
    expect(rpcWrites(proc, "turn/start")).toEqual([]);

    driver.normalizeLine(threadStartResult("th_prior"));
    driver.normalizeLine(threadStartedNotif("th_prior"));

    const turns = rpcWrites(proc, "turn/start");
    expect(turns).toHaveLength(1);
    expect(turns[0]!.params.threadId).toBe("th_prior");
    expect(turns[0]!.params.input).toEqual([{ type: "text", text: "hi" }]);
  });

  it("does not start a turn when the prompt is empty (a bare wake)", async () => {
    const { proc } = await spawnReadyCodex("th_abc", { prompt: "   " });

    expect(rpcWrites(proc, "turn/start")).toHaveLength(0);
  });
});

// A JSON-RPC error response to thread/resume — the prior thread's rollout is gone.
function missingRolloutError(message = "no rollout found for thread id th_prior"): string {
  return JSON.stringify({ jsonrpc: "2.0", id: 2, error: { message } });
}

describe("CodexDriver missing-rollout resume recovery", () => {
  it.each(["no rollout found for thread id th_prior", "not found for requested rollout"])("requires reset instead of replacing a missing rollout: %s", async (message) => {
    const { driver, proc } = await spawnReadyCodex(undefined, { config: { sessionId: "th_prior" } });
    expect(driver.normalizeLine(missingRolloutError(message))).toEqual([
      expect.objectContaining({ kind: "error", code: "reset_required" }),
    ]);
    expect(rpcWrites(proc, "thread/start")).toEqual([]);
    driver.normalizeLine(threadStartResult("th_fresh"));
    expect(rpcWrites(proc, "turn/start")).toEqual([]);
  });

  it.each(["codex-app", "codex-cli"] as const)(
    "maps already has an active writer on thread/resume to reset_required for %s",
    async (backend) => {
      const driver = new CodexDriver(backend);
      const { process: proc } = await driver.spawn({
        ...baseCtx(),
        backend,
        config: { sessionId: "th_prior" },
      });
      await Promise.resolve();
      const errorLine = JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        error: { code: -32603, message: "failed to resume thread th_prior: rollout already has an active writer" },
      });
      expect(driver.normalizeLine(errorLine)).toEqual([
        expect.objectContaining({ kind: "error", code: "reset_required", scope: "session" }),
      ]);
      expect(rpcWrites(proc, "thread/start")).toEqual([]);
      driver.normalizeLine(threadStartResult("th_fresh"));
      expect(rpcWrites(proc, "turn/start")).toEqual([]);
    },
  );

  it("maps already has an active writer on initial turn/start before turn/started to reset_required", async () => {
    const { driver, proc } = await spawnReadyCodex("th_prior", { config: { sessionId: "th_prior" } });
    const turns = rpcWrites(proc, "turn/start");
    expect(turns).toHaveLength(1);
    const turnStartErr = JSON.stringify({
      jsonrpc: "2.0",
      id: turns[0]!.id,
      error: { code: -32603, message: "thread th_prior already has an active writer" },
    });
    expect(driver.normalizeLine(turnStartErr)).toEqual([
      expect.objectContaining({ kind: "error", code: "reset_required", scope: "session" }),
    ]);
  });

  it("does not map unrelated thread/resume RPC errors to reset_required", async () => {
    const { driver } = await spawnReadyCodex(undefined, { config: { sessionId: "th_prior" } });
    const rateLimitLine = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      error: { code: -32603, message: "rate limit exceeded (HTTP 429)" },
    });
    expect(driver.normalizeLine(rateLimitLine)).toEqual([
      expect.objectContaining({ kind: "error", code: "codex.rpc.-32603" }),
    ]);
  });

  it("does not misclassify mid-session errors after turn/started as reset_required", async () => {
    const { driver } = await spawnReadyCodex("th_prior", { config: { sessionId: "th_prior" } });
    driver.normalizeLine(JSON.stringify({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "th_prior", turn: { id: "turn_1" } },
    }));
    const activeWriterErr = JSON.stringify({
      jsonrpc: "2.0",
      method: "error",
      params: { error: { message: "rollout already has an active writer" } },
    });
    expect(driver.normalizeLine(activeWriterErr)).toEqual([
      expect.objectContaining({ kind: "error", code: "codex.error" }),
    ]);
    const missingRolloutMidSession = JSON.stringify({
      jsonrpc: "2.0",
      method: "error",
      params: { error: { message: "no rollout found for sub-thread" } },
    });
    expect(driver.normalizeLine(missingRolloutMidSession)).toEqual([
      expect.objectContaining({ kind: "error", code: "codex.error" }),
    ]);
  });

  it("a successful resume does NOT trigger the fallback (no spurious fresh thread/start)", async () => {
    const { proc } = await spawnReadyCodex("th_prior", { config: { sessionId: "th_prior" } });

    // No fallback thread/start — only the handshake's thread/resume happened.
    expect(rpcWrites(proc, "thread/start")).toHaveLength(0);
    // And the prompt was delivered on the resumed thread.
    expect(rpcWrites(proc, "turn/start")).toHaveLength(1);
  });
});

describe("CodexDriver encodeMessage — turn/steer expectedTurnId", () => {
  it("busy steer includes expectedTurnId = the active turn id (codex requires it)", () => {
    const driver = new CodexDriver();
    // Adopt a thread + observe a turn/started so the normalizer has both ids.
    driver.normalizeLine(threadStartResult("th_1"));
    driver.normalizeLine(JSON.stringify({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "th_1", turn: { id: "turn_9" } } }));

    const encoded = driver.encodeMessage("hang on", "th_1", { mode: "busy" });
    const msg = JSON.parse(encoded!);
    expect(msg.method).toBe("turn/steer");
    expect(msg.params.threadId).toBe("th_1");
    expect(msg.params.expectedTurnId).toBe("turn_9");
    expect(msg.params.input).toEqual([{ type: "text", text: "hang on" }]);
  });

  it("correlates native ACK and refusal to exact attempts and suppresses duplicate or late RPC replies", () => {
    const driver = new CodexDriver();
    driver.normalizeLine(threadStartResult("th_1"));
    driver.normalizeLine(JSON.stringify({ method: "turn/started", params: { threadId: "th_1", turn: { id: "turn_9" } } }));
    const first = [{ commandId: "B", attemptId: "B-1" }];
    const rpc = JSON.parse(driver.encodeMessage("extra", "th_1", { mode: "busy", inputs: first })!);
    const refusal = JSON.stringify({ id: rpc.id, error: { code: -32602, message: "turn has finished" } });
    expect(driver.normalizeLine(refusal)).toEqual([{ kind: "input_returned", inputs: first, evidence: "explicitly_rejected", reason: "turn has finished", retryable: true }]);
    const next = [{ commandId: "B", attemptId: "B-2" }];
    const retry = JSON.parse(driver.encodeMessage("extra", "th_1", { mode: "busy", inputs: next })!);
    expect(driver.normalizeLine(refusal)).toEqual([]);
    const ack = JSON.stringify({ id: retry.id, result: {} });
    expect(driver.normalizeLine(ack)).toEqual([{ kind: "input_observed", inputs: next, evidence: "native_ack" }]);
    expect(driver.normalizeLine(ack)).toEqual([]);
    expect(driver.normalizeLine(JSON.stringify({ id: retry.id, error: { message: "late refusal" } }))).toEqual([]);
    expect(driver.currentSessionId).toBe("th_1");
  });

  it("does not create a new turn when a busy steer loses its native turn", () => {
    const driver = new CodexDriver();
    driver.normalizeLine(threadStartResult("th_1"));
    expect(driver.encodeMessage("hi", "th_1", { mode: "busy" })).toBeNull();
  });

  it("idle message is always a fresh turn/start (no expectedTurnId)", () => {
    const driver = new CodexDriver();
    driver.normalizeLine(threadStartResult("th_1"));
    driver.normalizeLine(JSON.stringify({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "th_1", turn: { id: "turn_9" } } }));
    const encoded = driver.encodeMessage("new topic", "th_1", { mode: "idle" });
    const msg = JSON.parse(encoded!);
    expect(msg.method).toBe("turn/start");
    expect(msg.params.expectedTurnId).toBeUndefined();
  });
});

describe("CodexDriver native turn interrupt", () => {
  it("interrupts the active turn over JSON-RPC without signaling the app-server", async () => {
    const { driver, proc } = await spawnReadyCodex("th_interrupt");
    driver.normalizeLine(JSON.stringify({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "th_interrupt", turn: { id: "turn_active" } },
    }));

    await expect(driver.interrupt({ requestId: "owner-1", reason: "owner_request" }, proc)).resolves.toBe(true);
    expect(rpcWrites(proc, "turn/interrupt")[0]!.params).toEqual({ threadId: "th_interrupt", turnId: "turn_active" });
    expect((proc as unknown as ReturnType<typeof simpleProcess>).kill).not.toHaveBeenCalled();
  });

  it("does not send an interrupt without an active turn or after its terminal event", async () => {
    const { driver, proc } = await spawnReadyCodex("th_interrupt");
    await expect(driver.interrupt({ requestId: "before", reason: "owner_request" }, proc)).resolves.toBe(false);

    driver.normalizeLine(JSON.stringify({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "th_interrupt", turn: { id: "turn_done" } },
    }));
    driver.normalizeLine(JSON.stringify({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "th_interrupt", turn: { id: "turn_done", status: "completed" } },
    }));
    await expect(driver.interrupt({ requestId: "after", reason: "owner_request" }, proc)).resolves.toBe(false);

    expect(rpcWrites(proc, "turn/interrupt")).toHaveLength(0);
  });
});

describe("CodexDriver live reasoning settings", () => {
  it("rejects an update when no live thread is available", async () => {
    await expect(new CodexDriver().updateSettings({ reasoningEffort: "high" })).resolves.toMatchObject({
      status: "failed",
      error: { code: "settings_thread_unavailable", retryable: true },
    });
  });

  it("correlates an explicit effort update by JSON-RPC id", async () => {
    const { driver, proc } = await spawnReadyCodex("th_settings");

    const pending = driver.updateSettings({ reasoningEffort: "xhigh" });
    const request = rpcWrites(proc, "thread/settings/update")[0]!;
    expect(request.params).toEqual({ threadId: "th_settings", effort: "xhigh" });
    expect(driver.normalizeLine(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: {} }))).toEqual([]);
    await expect(pending).resolves.toEqual({ status: "acknowledged", effective: "next_turn" });
  });

  it("sends null to restore Default and classifies method-not-found as unsupported", async () => {
    const { driver, proc } = await spawnReadyCodex("th_settings");

    const pending = driver.updateSettings({ reasoningEffort: null });
    const request = rpcWrites(proc, "thread/settings/update")[0]!;
    expect(request.params).toEqual({ threadId: "th_settings", effort: null });
    driver.normalizeLine(JSON.stringify({
      jsonrpc: "2.0",
      id: request.id,
      error: { code: -32601, message: "Method not found" },
    }));
    await expect(pending).resolves.toMatchObject({
      status: "unsupported",
      error: { code: "settings_update_unsupported" },
    });
  });

  it("maps a non-method RPC rejection to a sanitized retryable failure", async () => {
    const { driver, proc } = await spawnReadyCodex("th_settings");

    const pending = driver.updateSettings({ reasoningEffort: "high" });
    const request = rpcWrites(proc, "thread/settings/update")[0]!;
    driver.normalizeLine(JSON.stringify({
      jsonrpc: "2.0",
      id: request.id,
      error: { code: -32000, message: "settings rejected" },
    }));

    await expect(pending).resolves.toMatchObject({
      status: "failed",
      error: {
        category: "protocol",
        code: "settings_update_rejected",
        message: "settings rejected",
        retryable: true,
      },
    });
  });

  it("uses the fallback rejection message when the RPC error has no string message", async () => {
    const { driver, proc } = await spawnReadyCodex("th_settings");

    const pending = driver.updateSettings({ reasoningEffort: "high" });
    const request = rpcWrites(proc, "thread/settings/update")[0]!;
    driver.normalizeLine(JSON.stringify({
      jsonrpc: "2.0",
      id: request.id,
      error: { code: -32000, message: 42 },
    }));

    await expect(pending).resolves.toMatchObject({
      status: "failed",
      error: { message: "Codex rejected the settings update" },
    });
  });

  it("maps a synchronous settings write failure to a retryable result", async () => {
    const { driver, proc } = await spawnReadyCodex("th_settings");
    const stdin = (proc as unknown as { stdin: { write: ReturnType<typeof vi.fn> } }).stdin;
    stdin.write.mockImplementationOnce(() => {
      throw new Error("write exploded");
    });

    await expect(driver.updateSettings({ reasoningEffort: "high" })).resolves.toMatchObject({
      status: "failed",
      error: { code: "settings_update_write_failed", retryable: true },
    });
  });

  it("passes malformed non-settings lines through without claiming them", () => {
    const driver = new CodexDriver();
    expect(driver.normalizeLine("not-json")).toEqual([]);
    expect(driver.normalizeLine("null")).toEqual([]);
  });

  it("fails an in-flight update immediately when the Codex process exits", async () => {
    const { driver, proc } = await spawnReadyCodex("th_settings");

    const pending = driver.updateSettings({ reasoningEffort: "minimal" });
    (proc as unknown as EventEmitter).emit("exit", 1, null);

    await expect(pending).resolves.toMatchObject({
      status: "failed",
      error: { category: "process", code: "settings_process_exited", retryable: true },
    });
  });

  it("times out an unacknowledged update", () => withFakeTimers(async () => {
    const { driver, proc } = await spawnReadyCodex("th_settings");

    const pending = driver.updateSettings({ reasoningEffort: "minimal" });
    await vi.advanceTimersByTimeAsync(5_000);

    await expect(pending).resolves.toMatchObject({
      status: "failed",
      error: { category: "timeout", code: "settings_update_timeout", retryable: true },
    });
    expect(proc).toBeTruthy();
  }));

  it("ignores a timeout after its pending correlation was already removed", () => withFakeTimers(async () => {
    const { driver, proc } = await spawnReadyCodex("th_settings");

    void driver.updateSettings({ reasoningEffort: "minimal" });
    const request = rpcWrites(proc, "thread/settings/update")[0]!;
    (driver as unknown as { pendingSettingsUpdates: Map<number, unknown> })
      .pendingSettingsUpdates.delete(request.id);

    await vi.advanceTimersByTimeAsync(5_000);
  }));

  it("returns unsupported when updateSettings includes a model change", async () => {
    const { driver } = await spawnReadyCodex("th_settings_model");
    await expect(driver.updateSettings({ reasoningEffort: null, model: "gpt-5.4" })).resolves.toEqual({
      status: "unsupported",
    });
  });

  it("omits redundant model on thread/resume for same-model resumes and includes model when switching", async () => {
    const codexHome = mkTmp();
    const env = { CODEX_HOME: codexHome };
    const cfg = (model: string) => ({
      model: { kind: "named" as const, name: model },
      mode: "default" as const,
      environment: env,
    });

    // Initial thread/start records model for th_prefix.
    const { driver: d1, proc: p1 } = await spawnReadyCodex(undefined, {
      config: { runtimeConfig: cfg("gpt-5.4") },
    });
    expect(rpcWrites(p1, "thread/start")[0]!.params.model).toBe("gpt-5.4");
    d1.normalizeLine(JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      result: { thread: { id: "th_prefix" }, model: "gpt-5.4" },
    }));

    // Resuming same thread on same model omits redundant model field to keep prefix cache stable.
    const { proc: p2 } = await spawnReadyCodex(undefined, {
      config: { sessionId: "th_prefix", runtimeConfig: cfg("gpt-5.4") },
    });
    const sameResume = rpcWrites(p2, "thread/resume")[0]!;
    expect(sameResume.params.threadId).toBe("th_prefix");
    expect(sameResume.params).not.toHaveProperty("model");

    // Switching model on resume explicitly passes the new model and updates tracked model.
    const { driver: d3, proc: p3 } = await spawnReadyCodex(undefined, {
      config: { sessionId: "th_prefix", runtimeConfig: cfg("gpt-5.3-codex") },
    });
    expect(rpcWrites(p3, "thread/resume")[0]!.params.model).toBe("gpt-5.3-codex");
    d3.normalizeLine(JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      result: { thread: { id: "th_prefix" }, model: "gpt-5.3-codex" },
    }));

    // Subsequent resume on the switched model omits redundant model again.
    const { proc: p4 } = await spawnReadyCodex(undefined, {
      config: { sessionId: "th_prefix", runtimeConfig: cfg("gpt-5.3-codex") },
    });
    expect(rpcWrites(p4, "thread/resume")[0]!.params).not.toHaveProperty("model");

    // Off-root/child thread model observations must NOT pollute root thread model tracking.
    d3.normalizeLine(JSON.stringify({
      method: "rawResponse/completed",
      params: { threadId: "th_child_subagent", response: { model: "gpt-5.4-mini" } },
    }));
    const { driver: d5, proc: p5 } = await spawnReadyCodex(undefined, {
      config: { sessionId: "th_prefix", runtimeConfig: cfg("gpt-5.4-mini") },
    });
    expect(rpcWrites(p5, "thread/resume")[0]!.params.model).toBe("gpt-5.4-mini");

    // Model-switching resume whose response omits result.model still updates tracked model on session_init.
    d5.normalizeLine(JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      result: { thread: { id: "th_prefix" } },
    }));
    const { proc: p6 } = await spawnReadyCodex(undefined, {
      config: { sessionId: "th_prefix", runtimeConfig: cfg("gpt-5.4-mini") },
    });
    expect(rpcWrites(p6, "thread/resume")[0]!.params).not.toHaveProperty("model");

    // Mismatched session_init returns reset_required without polluting tracked thread models.
    const { driver: dMismatch } = await spawnReadyCodex(undefined, {
      config: { sessionId: "th_expected_mismatch", runtimeConfig: cfg("gpt-5.4") },
    });
    const mismatchEvents = dMismatch.normalizeLine(JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      result: { thread: { id: "th_wrong_mismatch" }, model: "gpt-5.4" },
    }));
    expect(mismatchEvents).toEqual([
      expect.objectContaining({ kind: "error", code: "reset_required", scope: "session" }),
    ]);
    const { proc: pWrong } = await spawnReadyCodex(undefined, {
      config: { sessionId: "th_wrong_mismatch", runtimeConfig: cfg("gpt-5.4") },
    });
    expect(rpcWrites(pWrong, "thread/resume")[0]!.params.model).toBe("gpt-5.4");

    // Bounded tracking evicts the oldest entry beyond 512 threads while keeping recent entries cached.
    for (let i = 0; i <= 512; i += 1) {
      const { driver: dEvict } = await spawnReadyCodex(undefined, {
        config: { runtimeConfig: cfg("gpt-5.4") },
      });
      dEvict.normalizeLine(JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        result: { thread: { id: `th_lru_${i}` }, model: "gpt-5.4" },
      }));
    }
    const { proc: pOldest } = await spawnReadyCodex(undefined, {
      config: { sessionId: "th_lru_0", runtimeConfig: cfg("gpt-5.4") },
    });
    expect(rpcWrites(pOldest, "thread/resume")[0]!.params.model).toBe("gpt-5.4");
    const { proc: pNewest } = await spawnReadyCodex(undefined, {
      config: { sessionId: "th_lru_512", runtimeConfig: cfg("gpt-5.4") },
    });
    expect(rpcWrites(pNewest, "thread/resume")[0]!.params).not.toHaveProperty("model");
  });
});

it("keeps CLI installation healthy but discards a successful catalog after cleanup rejection", async () => {
  const proc = probingProcess(request => ({ jsonrpc: "2.0", id: request.id, result: request.method === "model/list" ? { data: [{ id: "valid-model" }], nextCursor: null } : {} }));
  proc.pid = 42_424;
  runtimeMocks.spawnAgentProcess.mockReturnValueOnce(proc as never);
  runtimeMocks.killProcessTree.mockRejectedValueOnce(new Error("cleanup rejected"));
  await expect(new CodexDriver().probe()).resolves.toMatchObject({ status: "healthy", reasoning: undefined });
  expect(runtimeMocks.killProcessTree).toHaveBeenCalledWith(42_424, { graceMs: 250 });
});


describe("Codex source isolation", () => {
  it.each(["codex-app", "codex-cli"] as const)("does not probe or launch a fallback for missing %s", async (backend) => {
    runtimeMocks.resolveCodexCommand.mockReturnValue(undefined);
    const driver = new CodexDriver(backend);
    expect(await driver.probe()).toEqual({ status: "unhealthy", lastError: "not_installed" });
    expect(runtimeMocks.probeCliRuntime).not.toHaveBeenCalled();
    await expect(driver.spawn(baseCtx())).rejects.toMatchObject({ code: "not_installed" });
    expect(runtimeMocks.spawnAgentProcess).not.toHaveBeenCalled();
    expect(runtimeMocks.resolveCodexCommand).toHaveBeenCalledWith(undefined, {}, process.platform, backend);
  });

});
