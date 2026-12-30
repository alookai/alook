import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { probeCommandOutputAsync as ProbeOutputFn, probeCommandVersionAsync as ProbeVersionFn } from "../../internal/probe.js";
import { fakeLaunchContext } from "../../testing/adapter-fixture.js";
import { ClaudeDriver, parseClaudeEffortOptions } from "./index.js";

type VersionProbeResult = Awaited<ReturnType<typeof ProbeVersionFn>>;
type CommandOutputProbeResult = Awaited<ReturnType<typeof ProbeOutputFn>>;

const spawnAgentProcess = vi.hoisted(() => vi.fn());
const resolveClaudeCommand = vi.hoisted(() => vi.fn<() => string | null>());
const probeCommandVersionAsync = vi.hoisted(() => vi.fn<(command: string) => Promise<VersionProbeResult>>());
const probeCommandOutputAsync = vi.hoisted(() => vi.fn<(command: string, args: string[]) => Promise<CommandOutputProbeResult>>());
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
        models: [
          {
            id: "opus",
            supportedReasoningEfforts: [
              { value: "low" },
              { value: "medium" },
              { value: "high" },
              { value: "xhigh" },
              { value: "max" },
            ],
          },
          {
            id: "sonnet",
            supportedReasoningEfforts: [
              { value: "low" },
              { value: "medium" },
              { value: "high" },
              { value: "xhigh" },
              { value: "max" },
            ],
          },
          {
            id: "haiku",
            supportedReasoningEfforts: [
              { value: "low" },
              { value: "medium" },
              { value: "high" },
              { value: "xhigh" },
              { value: "max" },
            ],
          },
        ],
      },
    });
    expect(resolveClaudeCommand).toHaveBeenCalledTimes(1);
    expect(probeCommandVersionAsync).toHaveBeenCalledWith("/usr/local/bin/claude");
    expect(probeCommandOutputAsync).toHaveBeenCalledWith("/usr/local/bin/claude", ["--help"]);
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
        models: [
          { id: "opus", supportedReasoningEfforts: [{ value: "low" }, { value: "high" }] },
          { id: "sonnet", supportedReasoningEfforts: [{ value: "low" }, { value: "high" }] },
          { id: "haiku", supportedReasoningEfforts: [{ value: "low" }, { value: "high" }] },
        ],
      },
    });
    expect(resolveClaudeCommand).not.toHaveBeenCalled();
    expect(probeCommandVersionAsync).toHaveBeenCalledWith("/custom/claude");
    expect(probeCommandOutputAsync).toHaveBeenCalledWith("/custom/claude", ["--help"]);
  });

  it("falls back to unsupported with empty efforts when --help fails or lacks --effort", async () => {
    resolveClaudeCommand.mockReturnValue("/usr/local/bin/claude");
    probeCommandVersionAsync.mockResolvedValue({ ok: true, version: "1.2.3" });
    probeCommandOutputAsync.mockResolvedValueOnce({ ok: false, error: "ETIMEDOUT" });
    probeCommandOutputAsync.mockResolvedValueOnce({ ok: true, output: "  --model <model>\n" });

    const expected = {
      status: "healthy",
      version: "1.2.3",
      reasoning: {
        updateMode: "unsupported",
        models: [
          { id: "opus", supportedReasoningEfforts: [] },
          { id: "sonnet", supportedReasoningEfforts: [] },
          { id: "haiku", supportedReasoningEfforts: [] },
        ],
      },
    };
    expect(await new ClaudeDriver().probe()).toEqual(expected);
    expect(await new ClaudeDriver().probe()).toEqual(expected);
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
    const stdin = new PassThrough();
    const write = vi.spyOn(stdin, "write");
    const process = Object.assign(new EventEmitter(), { stdin });
    spawnAgentProcess.mockReturnValue(process);
    const workingDirectory = mkdtempSync(join(tmpdir(), "claude-driver-"));
    directories.push(workingDirectory);
    const ctx = fakeLaunchContext("claude", workingDirectory, {
      prompt: "hello",
      config: {
        sessionId: "session-1",
        runtimeConfig: {
          model: { kind: "default" },
          provider: { kind: "default" },
          mode: "default",
          command: "/custom/claude",
        },
      },
    });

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
    const stdin = new PassThrough();
    const write = vi.spyOn(stdin, "write");
    const process = Object.assign(new EventEmitter(), {
      stdin,
      exitCode: null,
      signalCode: null,
      kill: vi.fn(() => true),
    });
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
    const stdin = new PassThrough();
    const write = vi.spyOn(stdin, "write");
    const process = Object.assign(new EventEmitter(), {
      stdin,
      exitCode: null,
      signalCode: null,
      kill: vi.fn(() => true),
    });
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

  it("accepts a B-owned terminal after Claude's ownerless interrupted A boundary", async () => {
    const stdin = new PassThrough();
    const process = Object.assign(new EventEmitter(), {
      stdin,
      exitCode: null,
      signalCode: null,
      kill: vi.fn(() => true),
    });
    const driver = new ClaudeDriver();
    const receipt = driver.beginTurn();
    const root = receipt.slice("claude:".length);
    const steering = JSON.parse(driver.encodeMessage("queued", null, { mode: "busy" }));
    driver.normalizeLine(JSON.stringify({ type: "user", uuid: root, isReplay: true }));
    await driver.interrupt({ requestId: "interrupt-queued", reason: "owner_request" }, process);

    expect(driver.normalizeLine(JSON.stringify({
      type: "result",
      subtype: "error_during_execution",
      terminal_reason: "aborted_tools",
      is_error: true,
    }))).toEqual([]);
    expect(driver.normalizeLine(JSON.stringify({ type: "user", uuid: steering.uuid, isReplay: true }))).toEqual([]);
    expect(driver.normalizeLine(JSON.stringify({
      type: "result",
      subtype: "success",
      terminal_reason: "completed",
      is_error: false,
      user_message_uuid: steering.uuid,
    }))).toEqual([{
      kind: "turn_end",
      sessionId: undefined,
      turnOwner: receipt, outcome: "success" }]);
    expect(process.kill).not.toHaveBeenCalled();
  });

  it("ends an interrupted turn on Claude's ownerless aborted-streaming terminal", async () => {
    const stdin = new PassThrough();
    const process = Object.assign(new EventEmitter(), {
      stdin,
      exitCode: null,
      signalCode: null,
      kill: vi.fn(() => true),
    });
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
    const stdin = new PassThrough();
    const process = Object.assign(new EventEmitter(), {
      stdin,
      exitCode: null,
      signalCode: null,
      kill: vi.fn(() => true),
    });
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
    const stdin = new PassThrough();
    const write = vi.spyOn(stdin, "write");
    const process = Object.assign(new EventEmitter(), {
      stdin,
      exitCode: null,
      signalCode: null,
      kill: vi.fn(() => true),
    });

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

    const workingDirectory = mkdtempSync(join(tmpdir(), "claude-root-blocked-"));
    directories.push(workingDirectory);
    const ctx = fakeLaunchContext("claude", workingDirectory, {
      prompt: "hello",
      config: {
        runtimeConfig: {
          model: { kind: "default" },
          provider: { kind: "default" },
          mode: "default",
          command: "/custom/claude",
        },
      },
    });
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

    const stdin = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdin });
    spawnAgentProcess.mockReturnValue(child);
    const workingDirectory = mkdtempSync(join(tmpdir(), "claude-root-sandbox-"));
    directories.push(workingDirectory);
    const ctx = fakeLaunchContext("claude", workingDirectory, {
      prompt: "hello",
      config: {
        runtimeConfig: {
          model: { kind: "default" },
          provider: { kind: "default" },
          mode: "default",
          command: "/custom/claude",
          environment: { IS_SANDBOX: "1" },
        },
      },
    });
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
});
