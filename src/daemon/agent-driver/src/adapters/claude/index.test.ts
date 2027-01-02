import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { probeCommandOutputAsync as ProbeOutputFn, probeCommandVersionAsync as ProbeVersionFn } from "../../internal/probe.js";
import { fakeLaunchContext } from "../../testing/adapter-fixture.js";
import { ClaudeDriver, parseClaudeEffortOptions } from "./index.js";
import {
  MODEL_DISCOVERY_PROBE_TIMEOUT_MS,
  WINDOWS_DIRECT_MODEL_DISCOVERY_PROBE_TIMEOUT_MS,
} from "../../internal/model-discovery-error.js";

type VersionProbeResult = Awaited<ReturnType<typeof ProbeVersionFn>>;
type CommandOutputProbeResult = Awaited<ReturnType<typeof ProbeOutputFn>>;

const spawnAgentProcess = vi.hoisted(() => vi.fn());
const resolveClaudeCommand = vi.hoisted(() => vi.fn<() => string | null>());
const probeCommandVersionAsync = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<VersionProbeResult>>());
const probeCommandOutputAsync = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<CommandOutputProbeResult>>());
vi.mock("../../internal/kill-tree.js", async () => ({
  ...(await vi.importActual<typeof import("../../internal/kill-tree.js")>("../../internal/kill-tree.js")),
  spawnAgentProcess,
}));
vi.mock("../../internal/probe.js", async () => ({
  ...(await vi.importActual<typeof import("../../internal/probe.js")>("../../internal/probe.js")),
  resolveClaudeCommand,
  probeCommandVersionAsync,
  probeCommandOutputAsync,
}));

const CLAUDE_HELP_WITH_EFFORT = [
  "Usage: claude [options] [command] [prompt]",
  "",
  "Options:",
  "  --effort <level>                      Effort level for the current session",
  "                                        (low, medium, high, xhigh, max)",
  "  --exclude-dynamic-system-prompt-sections",
  "      Move per-machine sections from the system prompt.",
].join("\n");

const directories: string[] = [];
afterEach(() => {
  spawnAgentProcess.mockReset();
  resolveClaudeCommand.mockReset();
  probeCommandVersionAsync.mockReset();
  probeCommandOutputAsync.mockReset();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const CLAUDE_MODEL_IDS = ["opus", "sonnet", "haiku"] as const;

function makeClaudeModels(efforts: readonly string[]) {
  const supportedReasoningEfforts = efforts.map((value) => ({ value }));
  return CLAUDE_MODEL_IDS.map((id) => ({ id, supportedReasoningEfforts }));
}

function makeFakeClaudeProcess() {
  const stdin = new PassThrough();
  const write = vi.spyOn(stdin, "write");
  const process = Object.assign(new EventEmitter(), {
    stdin,
    exitCode: null,
    signalCode: null,
    kill: vi.fn(() => true),
  });
  return { stdin, write, process };
}

function makeClaudeLaunchCtx(
  prefix: string,
  extraConfig: Record<string, unknown> = {},
  extraRuntime: Record<string, unknown> = {},
) {
  const workingDirectory = mkdtempSync(join(tmpdir(), prefix));
  directories.push(workingDirectory);
  const ctx = fakeLaunchContext("claude", workingDirectory, {
    prompt: "hello",
    config: {
      ...extraConfig,
      runtimeConfig: {
        model: { kind: "default" },
        provider: { kind: "default" },
        mode: "default",
        command: "/custom/claude",
        ...extraRuntime,
      },
    },
  });
  return { workingDirectory, ctx };
}

describe("parseClaudeEffortOptions", () => {
  it("parses wrapped --effort choices in CLI order", () => {
    expect(parseClaudeEffortOptions(CLAUDE_HELP_WITH_EFFORT)).toEqual([
      { value: "low" },
      { value: "medium" },
      { value: "high" },
      { value: "xhigh" },
      { value: "max" },
    ]);
  });

  it("ignores unrelated flags, non-choice parentheticals, and deduplicates safely", () => {
    const output = [
      "  --effort-budget <n>  Other flag (a, b, c)",
      "  --effort <level>     Effort level (default: medium) (Low, HIGH, high, max)",
      "  --model <model>      Model (opus, sonnet)",
    ].join("\n");
    expect(parseClaudeEffortOptions(output)).toEqual([
      { value: "low" },
      { value: "high" },
      { value: "max" },
    ]);
  });

  it("fails closed on older CLIs without --effort or prose parentheticals", () => {
    expect(parseClaudeEffortOptions("  --model <model>  Choose model (opus, sonnet)\n")).toEqual([]);
    expect(parseClaudeEffortOptions("  --effort <level>  Effort level (e.g. high, max)\n")).toEqual([]);
    expect(parseClaudeEffortOptions("  --effort <level>  Effort level for the session\n")).toEqual([]);
  });
});

describe("ClaudeDriver", () => {
  it("reports an explicit missing command as unhealthy without probing --help", async () => {
    probeCommandVersionAsync.mockResolvedValue({ ok: false, error: "ENOENT" });
    expect(await new ClaudeDriver().probe("/definitely/missing/alook-claude")).toEqual({
      status: "unhealthy",
      lastError: "ENOENT",
    });
    expect(probeCommandVersionAsync).toHaveBeenCalledWith("/definitely/missing/alook-claude");
    expect(probeCommandOutputAsync).not.toHaveBeenCalled();
  });

  it("does not publish model aliases or run --help during installation-only probing", async () => {
    resolveClaudeCommand.mockReturnValue("/usr/local/bin/claude");
    probeCommandVersionAsync.mockResolvedValue({ ok: true, version: "2.1.220" });
    expect(await new ClaudeDriver().probe(undefined, false)).toEqual({
      status: "healthy",
      version: "2.1.220",
    });
    expect(probeCommandOutputAsync).not.toHaveBeenCalled();
    expect(spawnAgentProcess).not.toHaveBeenCalled();
  });

  it("discovers --effort levels on the resolved binary and marks context_preserving_restart", async () => {
    resolveClaudeCommand.mockReturnValue("/usr/local/bin/claude");
    probeCommandVersionAsync.mockResolvedValue({ ok: true, version: "2.1.220" });
    probeCommandOutputAsync.mockResolvedValue({ ok: true, output: CLAUDE_HELP_WITH_EFFORT });

    expect(await new ClaudeDriver().probe()).toEqual({
      status: "healthy",
      version: "2.1.220",
      reasoning: {
        updateMode: "context_preserving_restart",
        models: makeClaudeModels(["low", "medium", "high", "xhigh", "max"]),
      },
    });
    expect(resolveClaudeCommand).toHaveBeenCalledTimes(1);
    expect(probeCommandVersionAsync).toHaveBeenCalledWith("/usr/local/bin/claude");
    expect(probeCommandOutputAsync).toHaveBeenCalledWith(
      "/usr/local/bin/claude",
      ["--help"],
      process.platform,
      expect.objectContaining({ timeoutMs: expect.any(Number) }),
    );
  });

  it("probes --version and --help on an explicit command override without PATH discovery", async () => {
    probeCommandVersionAsync.mockResolvedValue({ ok: true, version: "2.1.220" });
    probeCommandOutputAsync.mockResolvedValue({ ok: true, output: "  --effort <level> (low, high)\n" });

    const result = await new ClaudeDriver().probe("/custom/claude");
    expect(result).toMatchObject({
      status: "healthy",
      version: "2.1.220",
      reasoning: {
        updateMode: "context_preserving_restart",
        models: makeClaudeModels(["low", "high"]),
      },
    });
    expect(resolveClaudeCommand).not.toHaveBeenCalled();
    expect(probeCommandVersionAsync).toHaveBeenCalledWith("/custom/claude");
    expect(probeCommandOutputAsync).toHaveBeenCalledWith(
      "/custom/claude",
      ["--help"],
      process.platform,
      expect.objectContaining({ timeoutMs: expect.any(Number) }),
    );
  });

  it("falls back to unsupported with empty efforts when --help fails or lacks --effort", async () => {
    resolveClaudeCommand.mockReturnValue("/usr/local/bin/claude");
    probeCommandVersionAsync.mockResolvedValue({ ok: true, version: "1.2.3" });
    probeCommandOutputAsync.mockResolvedValueOnce({ ok: false, error: "ETIMEDOUT" });
    probeCommandOutputAsync.mockResolvedValueOnce({ ok: true, output: "  --model <model>\n" });

    const baseExpected = {
      status: "healthy",
      version: "1.2.3",
      reasoning: {
        updateMode: "unsupported",
        models: makeClaudeModels([]),
      },
    };
    expect(await new ClaudeDriver().probe()).toEqual({
      ...baseExpected,
      modelDiscoveryError: {
        reason: "timeout",
        code: "claude_effort_probe_timeout",
        message: "Model discovery timed out; retry the request.",
      },
    });
    expect(await new ClaudeDriver().probe()).toEqual(baseExpected);
  });

  it("forwards options.env and remaining POSIX/Win32 model-discovery budget to --version and --help", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2027-01-01T00:00:00.000Z"));
      const customEnv = { PATH: "/custom/bin", CLAUDE_CONFIG_DIR: "/isolated/claude" };
      resolveClaudeCommand.mockReturnValue("/custom/bin/claude");
      probeCommandVersionAsync.mockImplementation(async () => {
        vi.advanceTimersByTime(1_500);
        return { ok: true, version: "2.1.220" };
      });
      probeCommandOutputAsync.mockResolvedValue({
        ok: false,
        error: "1",
        detail: "secret Bearer sk-abc123 /home/alice/key",
      });

      const linuxDriver = new ClaudeDriver({ geteuid: () => 1000, platform: "linux" });
      const linuxResult = await linuxDriver.probe(undefined, true, { env: customEnv });
      expect(probeCommandVersionAsync).toHaveBeenCalledWith(
        "/custom/bin/claude",
        [],
        { env: customEnv, baseEnv: customEnv },
      );
      expect(probeCommandOutputAsync).toHaveBeenCalledWith(
        "/custom/bin/claude",
        ["--help"],
        "linux",
        { timeoutMs: MODEL_DISCOVERY_PROBE_TIMEOUT_MS - 1_500, env: customEnv, baseEnv: customEnv },
      );
      expect(linuxResult).toMatchObject({
        status: "healthy",
        reasoning: { updateMode: "unsupported", models: makeClaudeModels([]) },
        modelDiscoveryError: {
          reason: "exit_nonzero",
          code: "claude_effort_probe_exit_nonzero",
        },
      });
      expect(linuxResult.modelDiscoveryError?.message).not.toContain("sk-abc123");
      expect(linuxResult.modelDiscoveryError?.message).not.toContain("/home/alice");

      probeCommandOutputAsync.mockClear();
      const winDriver = new ClaudeDriver({ geteuid: undefined, platform: "win32" });
      await winDriver.probe("C:\\tools\\claude.cmd", true, { env: customEnv });
      expect(probeCommandOutputAsync).toHaveBeenCalledWith(
        "C:\\tools\\claude.cmd",
        ["--help"],
        "win32",
        {
          timeoutMs: WINDOWS_DIRECT_MODEL_DISCOVERY_PROBE_TIMEOUT_MS - 1_500,
          env: customEnv,
          baseEnv: customEnv,
        },
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an unhealthy default Claude probe unchanged without adding a catalog", async () => {
    resolveClaudeCommand.mockReturnValue(null);

    expect(await new ClaudeDriver().probe()).toEqual({
      status: "unhealthy",
      lastError: "not_on_path",
    });
    expect(probeCommandVersionAsync).not.toHaveBeenCalled();
    expect(probeCommandOutputAsync).not.toHaveBeenCalled();
  });

  it("encodes same-turn safe-boundary input with the active resumed session", () => {
    const driver = new ClaudeDriver();
    expect(driver.currentSessionId).toBeNull();
    const rootReceipt = driver.beginTurn();
    const idle = JSON.parse(driver.encodeMessage("first", "session-1", { mode: "idle" }));
    const busy = JSON.parse(driver.encodeMessage("follow up", "session-1", { mode: "busy" }));
    expect(idle).toEqual({
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "first" }] },
      uuid: rootReceipt.slice("claude:".length),
      session_id: "session-1",
    });
    expect(busy).toEqual({
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "follow up" }] },
      uuid: expect.stringMatching(/^[0-9a-f-]{36}$/),
      priority: "now",
      session_id: "session-1",
    });
    expect(busy.uuid).not.toBe(idle.uuid);
  });

  it("spawns the configured command and writes the initial stream-json message", async () => {
    const { write, process } = makeFakeClaudeProcess();
    spawnAgentProcess.mockReturnValue(process);
    const { workingDirectory, ctx } = makeClaudeLaunchCtx("claude-driver-", { sessionId: "session-1" });

    const driver = new ClaudeDriver();
    const receipt = driver.beginTurn();
    await expect(driver.spawn(ctx)).resolves.toEqual({ process });
    expect(spawnAgentProcess).toHaveBeenCalledWith(
      "/custom/claude",
      expect.any(Array),
      expect.objectContaining({ cwd: workingDirectory }),
    );
    expect(write).toHaveBeenCalledWith(expect.stringContaining('"text":"hello"'));
    expect(write).toHaveBeenCalledWith(expect.stringContaining(`"uuid":"${receipt.slice("claude:".length)}"`));
  });

  it("interrupts an active turn with a native control request without signaling the process", async () => {
    const { write, process } = makeFakeClaudeProcess();
    const driver = new ClaudeDriver();
    const receipt = driver.beginTurn();
    const root = receipt.slice("claude:".length);
    driver.normalizeLine(JSON.stringify({ type: "user", uuid: root, isReplay: true }));

    await expect(driver.interrupt(
      { requestId: "interrupt-1", reason: "owner_request" },
      process,
    )).resolves.toBe(true);

    expect(JSON.parse(String(write.mock.calls[0]![0]))).toEqual({
      type: "control_request",
      request_id: "interrupt-1",
      request: { subtype: "interrupt" },
    });
    expect(process.kill).not.toHaveBeenCalled();
  });

  it("defers a pre-root-ack interrupt until root replay and writes one native frame", async () => {
    const { write, process } = makeFakeClaudeProcess();
    const driver = new ClaudeDriver();
    const receipt = driver.beginTurn();
    const root = receipt.slice("claude:".length);

    await expect(driver.interrupt(
      { requestId: "interrupt-before-ack", reason: "owner_request" },
      process,
    )).resolves.toBe(true);
    await expect(driver.interrupt(
      { requestId: "retry-before-ack", reason: "owner_request" },
      process,
    )).resolves.toBe(true);
    expect(write).not.toHaveBeenCalled();

    driver.normalizeLine(JSON.stringify({ type: "system", subtype: "init", session_id: "s1" }));
    expect(write).not.toHaveBeenCalled();
    driver.normalizeLine(JSON.stringify({ type: "user", uuid: root, isReplay: true }));
    expect(write).toHaveBeenCalledOnce();
    expect(JSON.parse(String(write.mock.calls[0]![0]))).toEqual({
      type: "control_request",
      request_id: "interrupt-before-ack",
      request: { subtype: "interrupt" },
    });
    expect(process.kill).not.toHaveBeenCalled();
  });

  it(
    "claims Claude's ownerless interrupted terminal and returns unacked stdin steer as retryable instead of hanging",
    async () => {
    const { process } = makeFakeClaudeProcess();
    const driver = new ClaudeDriver();
    const receipt = driver.beginTurn();
    const root = receipt.slice("claude:".length);
    const steerInput = [{ commandId: "steer-1", attemptId: "steer-1" }];
    driver.encodeMessage("queued", null, { mode: "busy", inputs: steerInput });
    driver.normalizeLine(JSON.stringify({ type: "user", uuid: root, isReplay: true }));
    await driver.interrupt({ requestId: "interrupt-queued", reason: "owner_request" }, process);

    expect(driver.normalizeLine(JSON.stringify({
      type: "result",
      subtype: "error_during_execution",
      terminal_reason: "aborted_tools",
      is_error: true,
    }))).toEqual([
      {
        kind: "input_returned",
        inputs: steerInput,
        evidence: "unknown",
        reason: "Claude interrupted before confirming queued input",
        retryable: true,
      },
      {
        kind: "turn_end",
        sessionId: undefined,
        turnOwner: receipt,
        outcome: "interrupted",
      },
    ]);
    expect(process.kill).not.toHaveBeenCalled();
  });

  it("ends an interrupted turn on Claude's ownerless aborted-streaming terminal", async () => {
    const { process } = makeFakeClaudeProcess();
    const driver = new ClaudeDriver();
    const receipt = driver.beginTurn();
    const root = receipt.slice("claude:".length);
    const steering = JSON.parse(driver.encodeMessage("queued", null, { mode: "busy" }));

    expect(driver.normalizeLine(JSON.stringify({ type: "user", uuid: root, isReplay: true }))).toEqual([]);
    await expect(driver.interrupt(
      { requestId: "interrupt-1", reason: "owner_request" },
      process,
    )).resolves.toBe(true);
    expect(driver.normalizeLine(JSON.stringify({
      type: "result",
      subtype: "success",
      terminal_reason: "aborted_tools",
      user_message_uuid: root,
    }))).toEqual([]);
    expect(driver.normalizeLine(JSON.stringify({ type: "user", uuid: steering.uuid, isReplay: true }))).toEqual([]);
    expect(driver.normalizeLine(JSON.stringify({
      type: "user",
      uuid: "synthetic-interrupt",
      message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] },
    }))).toEqual([]);

    const terminal = JSON.stringify({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      terminal_reason: "aborted_streaming",
    });
    expect(driver.normalizeLine(terminal)).toEqual([{
      kind: "turn_end",
      sessionId: undefined,
      turnOwner: receipt,
      outcome: "interrupted",
    }]);
    expect(driver.normalizeLine(terminal)).toEqual([]);
    expect(process.kill).not.toHaveBeenCalled();
  });

  it("ends a pre-ack interrupt on Claude's ownerless aborted-tools terminal", async () => {
    const { process } = makeFakeClaudeProcess();
    const driver = new ClaudeDriver();
    const receipt = driver.beginTurn();
    const root = receipt.slice("claude:".length);

    await expect(driver.interrupt(
      { requestId: "interrupt-before-root-ack", reason: "owner_request" },
      process,
    )).resolves.toBe(true);
    expect(driver.normalizeLine(JSON.stringify({ type: "user", uuid: root, isReplay: true }))).toEqual([]);
    expect(driver.normalizeLine(JSON.stringify({
      type: "user",
      uuid: "synthetic-interrupt",
      message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] },
    }))).toEqual([]);

    const terminal = JSON.stringify({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      terminal_reason: "aborted_tools",
    });
    expect(driver.normalizeLine(terminal)).toEqual([{
      kind: "turn_end",
      sessionId: undefined,
      turnOwner: receipt,
      outcome: "interrupted",
    }]);
    expect(driver.normalizeLine(terminal)).toEqual([]);
    expect(process.kill).not.toHaveBeenCalled();
  });

  it("does not send a control request when no Claude turn is active", async () => {
    const { write, process } = makeFakeClaudeProcess();

    await expect(new ClaudeDriver().interrupt(
      { requestId: "interrupt-1", reason: "owner_request" },
      process,
    )).resolves.toBe(false);
    expect(write).not.toHaveBeenCalled();
    expect(process.kill).not.toHaveBeenCalled();
  });

  it("fails closed in probe() and spawn() when running as Linux root (uid=0) without IS_SANDBOX", async () => {
    resolveClaudeCommand.mockReturnValue("/usr/local/bin/claude");
    probeCommandVersionAsync.mockResolvedValue({ ok: true, version: "2.1.220" });
    const rootDriver = new ClaudeDriver({ geteuid: () => 0, platform: "linux" });

    const probeResult = await rootDriver.probe(undefined, true, { env: {} });
    expect(probeResult).toEqual({
      status: "unhealthy",
      version: "2.1.220",
      lastError: "claude_root_not_allowed",
      lastErrorDetail: expect.stringContaining("IS_SANDBOX=1"),
    });
    expect(probeCommandOutputAsync).not.toHaveBeenCalled();

    const probeFalseSandbox = await rootDriver.probe(undefined, false, { env: { IS_SANDBOX: "0" } });
    expect(probeFalseSandbox.status).toBe("unhealthy");
    expect(probeFalseSandbox.lastError).toBe("claude_root_not_allowed");

    const { ctx } = makeClaudeLaunchCtx("claude-root-blocked-");
    await expect(rootDriver.spawn(ctx)).rejects.toMatchObject({
      code: "claude_root_not_allowed",
      message: expect.stringContaining("non-root"),
    });
    expect(spawnAgentProcess).not.toHaveBeenCalled();
  });

  it("reports not_on_path before root check when claude binary is absent on uid=0", async () => {
    resolveClaudeCommand.mockReturnValue(null);
    const rootDriver = new ClaudeDriver({ geteuid: () => 0, platform: "linux" });
    expect(await rootDriver.probe(undefined, true, { env: {} })).toEqual({
      status: "unhealthy",
      lastError: "not_on_path",
    });
    expect(probeCommandVersionAsync).not.toHaveBeenCalled();
  });

  it("allows probe() and spawn() on uid=0 when IS_SANDBOX=1 is explicitly set and preserves IS_SANDBOX", async () => {
    resolveClaudeCommand.mockReturnValue("/usr/local/bin/claude");
    probeCommandVersionAsync.mockResolvedValue({ ok: true, version: "2.1.220" });
    probeCommandOutputAsync.mockResolvedValue({ ok: true, output: CLAUDE_HELP_WITH_EFFORT });
    const rootDriver = new ClaudeDriver({ geteuid: () => 0, platform: "linux" });

    const probed = await rootDriver.probe(undefined, true, { env: { IS_SANDBOX: "1" } });
    expect(probed.status).toBe("healthy");
    expect(probed.version).toBe("2.1.220");
    expect(probeCommandOutputAsync).toHaveBeenCalledOnce();

    const { process: child } = makeFakeClaudeProcess();
    spawnAgentProcess.mockReturnValue(child);
    const { ctx } = makeClaudeLaunchCtx("claude-root-sandbox-", {}, { environment: { IS_SANDBOX: "1" } });
    rootDriver.beginTurn();
    await expect(rootDriver.spawn(ctx)).resolves.toEqual({ process: child });
    expect(spawnAgentProcess).toHaveBeenCalledWith(
      "/custom/claude",
      expect.any(Array),
      expect.objectContaining({
        env: expect.objectContaining({ IS_SANDBOX: "1" }),
      }),
    );
  });

  it("keeps non-root uid=1000 and win32 (no geteuid) healthy without IS_SANDBOX", async () => {
    resolveClaudeCommand.mockReturnValue("/usr/local/bin/claude");
    probeCommandVersionAsync.mockResolvedValue({ ok: true, version: "2.1.220" });

    const nonRoot = new ClaudeDriver({ geteuid: () => 1000, platform: "linux" });
    expect(await nonRoot.probe(undefined, false, { env: {} })).toEqual({
      status: "healthy",
      version: "2.1.220",
    });

    const winDriver = new ClaudeDriver({ geteuid: undefined, platform: "win32" });
    expect(await winDriver.probe(undefined, false, { env: {} })).toEqual({
      status: "healthy",
      version: "2.1.220",
    });
  });

  it("steers with priority=next while compacting and restores priority=now after compaction or turn end", () => {
    const driver = new ClaudeDriver();
    const receipt = driver.beginTurn();
    const rootUuid = receipt.slice("claude:".length);
    driver.normalizeLine(JSON.stringify({ type: "user", uuid: rootUuid, isReplay: true }));

    expect(JSON.parse(driver.encodeMessage("before compact", "s-1", { mode: "busy" })).priority).toBe("now");

    driver.normalizeLine(JSON.stringify({ type: "system", subtype: "status", status: "compacting" }));
    expect(JSON.parse(driver.encodeMessage("during compact", "s-1", { mode: "busy" })).priority).toBe("next");

    driver.normalizeLine(JSON.stringify({ type: "system", subtype: "compact_boundary" }));
    expect(JSON.parse(driver.encodeMessage("after compact", "s-1", { mode: "busy" })).priority).toBe("now");

    driver.normalizeLine(JSON.stringify({ type: "system", subtype: "status", status: "compacting" }));
    expect(JSON.parse(driver.encodeMessage("during compact 2", "s-1", { mode: "busy" })).priority).toBe("next");
    // Aborted compaction emits status: null without compact_boundary and must restore priority=now.
    driver.normalizeLine(JSON.stringify({ type: "system", subtype: "status", status: null }));
    expect(JSON.parse(driver.encodeMessage("after aborted compact", "s-1", { mode: "busy" })).priority).toBe("now");

    driver.normalizeLine(JSON.stringify({ type: "system", subtype: "status", status: "compacting" }));
    expect(JSON.parse(driver.encodeMessage("during compact 3", "s-1", { mode: "busy" })).priority).toBe("next");
    driver.normalizeLine(JSON.stringify({ type: "result", subtype: "success", user_message_uuid: rootUuid }));
    expect(JSON.parse(driver.encodeMessage("after turn end", "s-1", { mode: "busy" })).priority).toBe("now");
  });

  it("applies live set_model via control_request and falls back cleanly on effort change, error, or exit", async () => {
    const stdin = new PassThrough();
    const write = vi.spyOn(stdin, "write");
    const child = Object.assign(new EventEmitter(), { stdin });
    spawnAgentProcess.mockReturnValue(child);
    const workingDirectory = mkdtempSync(join(tmpdir(), "claude-set-model-"));
    directories.push(workingDirectory);
    const ctx = fakeLaunchContext("claude", workingDirectory, {
      prompt: "hello",
      config: {
        runtimeConfig: {
          model: { kind: "named", name: "opus" },
          provider: { kind: "default" },
          mode: "default",
          reasoningEffort: "high",
          command: "/custom/claude",
        },
      },
    });
    const driver = new ClaudeDriver();
    driver.beginTurn();
    await driver.spawn(ctx);
    write.mockClear();

    // Effort mismatch or missing model returns unsupported so caller restarts safely.
    await expect(driver.updateSettings({ reasoningEffort: "low" })).resolves.toEqual({ status: "unsupported" });
    await expect(driver.updateSettings({
      reasoningEffort: "low",
      model: "sonnet",
    })).resolves.toEqual({ status: "unsupported" });
    await expect(driver.updateSettings({ reasoningEffort: "high", model: "bad model!" })).resolves.toMatchObject({
      status: "failed",
      error: { code: "invalid_model" },
    });

    // Live model-only switch sends control_request and correlates control_response.
    const pendingOk = driver.updateSettings({ reasoningEffort: "high", model: "sonnet" });
    const reqOk = JSON.parse(String(write.mock.calls[0]![0]));
    expect(reqOk).toEqual({
      type: "control_request",
      request_id: expect.any(String),
      request: { subtype: "set_model", model: "sonnet" },
    });
    expect(driver.normalizeLine(JSON.stringify({
      type: "control_response",
      response: { subtype: "success", request_id: reqOk.request_id, response: {} },
    }))).toEqual([]);
    await expect(pendingOk).resolves.toEqual({
      status: "applied",
      observed: { reasoningEffort: "high", model: "sonnet" },
    });

    // Unsupported control_response error maps to unsupported.
    const pendingUnsupported = driver.updateSettings({ reasoningEffort: "high", model: null });
    const reqNull = JSON.parse(String(write.mock.calls[1]![0]));
    expect(reqNull.request).toEqual({ subtype: "set_model" });
    driver.normalizeLine(JSON.stringify({
      type: "control_response",
      response: { subtype: "error", request_id: reqNull.request_id, error: "Unknown subtype set_model" },
    }));
    await expect(pendingUnsupported).resolves.toMatchObject({ status: "unsupported" });

    // Non-unsupported control_response error maps to settings_update_rejected; malformed lines are ignored.
    const pendingRejected = driver.updateSettings({ reasoningEffort: "high", model: "sonnet" });
    const reqRejected = JSON.parse(String(write.mock.calls[2]![0]));
    expect(driver.normalizeLine(JSON.stringify({ type: "control_response", response: "bad" }))).toEqual([]);
    expect(driver.normalizeLine(JSON.stringify({
      type: "control_response",
      response: { request_id: 123 },
    }))).toEqual([]);
    expect(driver.normalizeLine(JSON.stringify({
      type: "control_response",
      response: { subtype: "error", request_id: "unknown-id", error: "ignored" },
    }))).toEqual([]);
    driver.normalizeLine(JSON.stringify({
      type: "control_response",
      response: { subtype: "error", request_id: reqRejected.request_id, error: "Model overloaded" },
    }));
    await expect(pendingRejected).resolves.toMatchObject({
      status: "failed",
      error: { code: "settings_update_rejected", message: "Model overloaded" },
    });
    const pendingEmptyErr = driver.updateSettings({ reasoningEffort: "high", model: "sonnet" });
    const reqEmptyErr = JSON.parse(String(write.mock.calls[3]![0]));
    driver.normalizeLine(JSON.stringify({
      type: "control_response",
      response: { subtype: "error", request_id: reqEmptyErr.request_id, error: "   " },
    }));
    await expect(pendingEmptyErr).resolves.toMatchObject({
      status: "failed",
      error: { code: "settings_update_rejected", message: "Claude rejected the set_model control request" },
    });

    // Synchronous stdin.write throw settles with settings_update_write_failed.
    write.mockImplementationOnce(() => {
      throw new Error("EPIPE");
    });
    await expect(driver.updateSettings({ reasoningEffort: "high", model: "haiku" })).resolves.toMatchObject({
      status: "failed",
      error: { code: "settings_update_write_failed" },
    });

    // Process exit fails pending set_model requests and clears proc so subsequent updates report unavailable.
    const pendingExit = driver.updateSettings({ reasoningEffort: "high", model: "haiku" });
    child.emit("exit", 0, null);
    await expect(pendingExit).resolves.toMatchObject({
      status: "failed",
      error: { code: "settings_process_exited" },
    });
    await expect(driver.updateSettings({ reasoningEffort: "high", model: "sonnet" })).resolves.toMatchObject({
      status: "failed",
      error: { code: "settings_session_unavailable" },
    });

    // Process error also fails pending set_model requests and clears proc.
    const stdin2 = new PassThrough();
    const child2 = Object.assign(new EventEmitter(), { stdin: stdin2 });
    spawnAgentProcess.mockReturnValue(child2);
    driver.beginTurn();
    await driver.spawn(ctx);
    const pendingErr = driver.updateSettings({ reasoningEffort: "high", model: "haiku" });
    child2.emit("error", new Error("spawn EPIPE"));
    await expect(pendingErr).resolves.toMatchObject({
      status: "failed",
      error: { code: "settings_process_error" },
    });
    await expect(driver.updateSettings({ reasoningEffort: "high", model: "sonnet" })).resolves.toMatchObject({
      status: "failed",
      error: { code: "settings_session_unavailable" },
    });
  });

  it("times out an unacknowledged Claude live set_model request", async () => {
    vi.useFakeTimers();
    try {
      const stdin = new PassThrough();
      const child = Object.assign(new EventEmitter(), { stdin });
      spawnAgentProcess.mockReturnValue(child);
      const workingDirectory = mkdtempSync(join(tmpdir(), "claude-set-model-timeout-"));
      directories.push(workingDirectory);
      const ctx = fakeLaunchContext("claude", workingDirectory, {
        prompt: "hello",
        config: {
          runtimeConfig: {
            model: { kind: "named", name: "opus" },
            provider: { kind: "default" },
            mode: "default",
            reasoningEffort: "high",
            command: "/custom/claude",
          },
        },
      });
      const driver = new ClaudeDriver();
      driver.beginTurn();
      await driver.spawn(ctx);

      const pending = driver.updateSettings({ reasoningEffort: "high", model: "sonnet" });
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(pending).resolves.toMatchObject({
        status: "failed",
        error: { category: "timeout", code: "settings_update_timeout", retryable: true },
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
