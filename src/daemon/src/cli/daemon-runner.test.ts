import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gunzipSync } from "node:zlib";
import { createServer } from "node:http";
import type { Socket } from "node:net";
import { WebSocketServer } from "ws";
import { WsControlChannel, type WebSocketFactory } from "../server/ws-control-channel";
import type { PreparedDaemon } from "./daemon-runner";
import {
  createDaemonProcessLogger,
  DAEMON_LOG_MAX_BYTES,
  handleAuthRejectedPostStop,
  logDaemonStartup,
  logDaemonUp,
  runPreparedDaemon,
} from "./daemon-runner";
import { createRotatingFileSink } from "../util/rotating-file-sink";
import {
  isAutoUpdateVersionBlocked,
  readAutoUpdateState,
  writeAutoUpdateState,
} from "../daemon/auto-update-scheduler";

const runnerDaemonHarness = vi.hoisted(() => {
  const create = vi.fn();
  return { create };
});

const runnerDiagnosticHarness = vi.hoisted(() => {
  const upload = vi.fn(async () => ({ kind: "retryable" as const }));
  const fail = vi.fn(async () => ({ kind: "terminal" as const, status: "failed" as const }));
  const transport = { upload, fail };
  const collect = vi.fn(async () => ({ status: "pending" as const }));
  const recover = vi.fn(async () => {});
  const shutdown = vi.fn(async () => {});
  const coordinator = { collect, recover, shutdown };
  const createTransport = vi.fn((..._args: unknown[]) => transport);
  const createCoordinator = vi.fn((..._args: unknown[]) => coordinator);
  return {
    upload,
    fail,
    transport,
    collect,
    recover,
    shutdown,
    coordinator,
    createTransport,
    createCoordinator,
  };
});

const runnerSelfUpdateHarness = vi.hoisted(() => ({
  lastStopSignal: undefined as AbortSignal | undefined,
}));

vi.mock("./daemon-self-update.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./daemon-self-update.js")>();
  return {
    ...actual,
    createDaemonSelfUpdateController: (
      context: Parameters<typeof actual.createDaemonSelfUpdateController>[0],
      deps?: Parameters<typeof actual.createDaemonSelfUpdateController>[1],
    ) => {
      runnerSelfUpdateHarness.lastStopSignal = deps?.stopSignal;
      return actual.createDaemonSelfUpdateController(context, deps);
    },
    createDaemonSelfUpdateHandler: (
      context: Parameters<typeof actual.createDaemonSelfUpdateHandler>[0],
      deps?: Parameters<typeof actual.createDaemonSelfUpdateHandler>[1],
    ) => {
      runnerSelfUpdateHarness.lastStopSignal = deps?.stopSignal;
      return actual.createDaemonSelfUpdateHandler(context, deps);
    },
  };
});

vi.mock("../daemon/create-daemon.js", () => ({
  createDaemon: (...args: unknown[]) => runnerDaemonHarness.create(...args),
}));

vi.mock("../diagnostics/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../diagnostics/index.js")>();
  return {
    ...actual,
    createDiagnosticHttpTransport: (...args: unknown[]) => runnerDiagnosticHarness.createTransport(...args),
    createDiagnosticReportCoordinator: (...args: unknown[]) => runnerDiagnosticHarness.createCoordinator(...args),
  };
});

const RUNNER_PROCESS_EVENTS = ["uncaughtException", "unhandledRejection", "SIGINT", "SIGTERM"] as const;

function preparedDaemon(dir: string): PreparedDaemon {
  return {
    machineId: "machine-1",
    machineKey: "cmk_PRIVATE_RUNNER_KEY",
    serverUrl: "https://community.example",
    wsUrl: "wss://community.example/ws",
    baseDir: path.join(dir, "agents"),
    daemonDir: dir,
    statusFilePath: path.join(dir, "status.json"),
    agentCliPath: undefined,
    runtimeReport: [],
    healthyRuntimeIds: [],
    hostname: "host",
    platform: "test",
    arch: "test",
    osRelease: "test",
    daemonVersion: "1.2.3",
    ownerToken: "owner-private",
    startedAt: "2026-08-12T00:00:00.000Z",
  };
}

function resetDiagnosticHarness(): void {
  runnerSelfUpdateHarness.lastStopSignal = undefined;
  runnerDaemonHarness.create.mockReset();
  runnerDiagnosticHarness.upload.mockReset().mockResolvedValue({ kind: "retryable" });
  runnerDiagnosticHarness.fail.mockReset().mockResolvedValue({ kind: "terminal", status: "failed" });
  runnerDiagnosticHarness.collect.mockReset().mockResolvedValue({ status: "pending" });
  runnerDiagnosticHarness.recover.mockReset().mockResolvedValue(undefined);
  runnerDiagnosticHarness.shutdown.mockReset().mockResolvedValue(undefined);
  runnerDiagnosticHarness.createTransport.mockReset().mockReturnValue(runnerDiagnosticHarness.transport);
  runnerDiagnosticHarness.createCoordinator.mockReset().mockReturnValue(runnerDiagnosticHarness.coordinator);
}

function processListenerSnapshot(): Map<string, Set<(...args: never[]) => unknown>> {
  return new Map(RUNNER_PROCESS_EVENTS.map((event) => {
    const listeners = process.listeners(
      event as Parameters<typeof process.listeners>[0],
    ) as Array<(...args: never[]) => unknown>;
    return [event, new Set(listeners)];
  }));
}

function removeNewProcessListeners(before: Map<string, Set<(...args: never[]) => unknown>>): void {
  for (const event of RUNNER_PROCESS_EVENTS) {
    const existing = before.get(event)!;
    const listeners = process.listeners(
      event as Parameters<typeof process.listeners>[0],
    ) as Array<(...args: never[]) => unknown>;
    for (const listener of listeners) {
      if (!existing.has(listener)) process.removeListener(event, listener as never);
    }
  }
}

function installDaemonHarness(dir: string, events: string[] = []) {
  const state: { options?: Record<string, unknown> } = {};
  const stop = vi.fn(async () => { events.push("daemon-stop"); });
  const fsmTraceSource = { openSnapshot: vi.fn() };
  runnerDaemonHarness.create.mockImplementation(async (options: Record<string, unknown>) => {
    state.options = options;
    const supplySources = options.onDiagnosticSources as ((sources: unknown) => void) | undefined;
    supplySources?.({ fsmTraceSource, statusFilePath: path.join(dir, "status.json") });
    return {
      proxyUrl: "http://127.0.0.1:1234",
      onOpen: vi.fn(),
      stop,
    };
  });
  return { state, stop, fsmTraceSource };
}

describe("daemon runner logger", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-runner-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("retries a stalled real upgrade and resyncs without restarting the runner", async () => {
    resetDiagnosticHarness();
    const listenersBefore = processListenerSnapshot();
    const initError = new Error("capture production transport");
    runnerDaemonHarness.create.mockRejectedValueOnce(initError);
    let channel: WsControlChannel | undefined;
    const server = createServer();
    const sockets = new Set<Socket>();
    const wss = new WebSocketServer({ noServer: true });
    let upgrades = 0;
    let firstUpgrade!: () => void;
    const stalled = new Promise<void>((resolve) => { firstUpgrade = resolve; });
    const frames: Array<Record<string, unknown>> = [];
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    server.on("upgrade", (request, socket, head) => {
      upgrades++;
      if (upgrades === 1) {
        firstUpgrade();
        return;
      }
      wss.handleUpgrade(request, socket, head, (ws) => {
        ws.on("message", (data) => frames.push(JSON.parse(String(data))));
        ws.send(JSON.stringify({ type: "machine:heartbeat", nonce: "recovered" }));
      });
    });
    try {
      await expect(runPreparedDaemon(preparedDaemon(dir), {
        foreground: false,
        releaseOwnership: vi.fn(),
      })).rejects.toBe(initError);
      const options = runnerDaemonHarness.create.mock.calls[0]![0] as {
        webSocketFactory: WebSocketFactory;
      };
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as { port: number }).port;
      channel = new WsControlChannel({
        url: `ws://127.0.0.1:${port}`,
        webSocketFactory: options.webSocketFactory,
        reconnect: { baseMs: 10, maxMs: 10 },
      });
      channel.onResync(() => ({
        ready: { runtimeReport: [], runningAgents: ["live-agent"] },
        sessions: [{ agentId: "live-agent", sessionId: "session-kept", launchId: "launch-kept" }],
      }));
      channel.connect();
      await stalled;
      await vi.waitFor(() => {
        expect(channel!.status).toBe("open");
        expect(frames).toEqual(expect.arrayContaining([
          expect.objectContaining({ type: "ready", runningAgents: ["live-agent"] }),
          expect.objectContaining({ type: "agent_session", sessionId: "session-kept" }),
          { type: "machine_heartbeat_ack", nonce: "recovered" },
        ]));
      }, { timeout: 35_000, interval: 100 });
      expect(upgrades).toBe(2);
    } finally {
      channel?.close();
      for (const ws of wss.clients) ws.terminate();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      removeNewProcessListeners(listenersBefore);
    }
  }, 40_000);

  it("writes one structured JSON record per physical line with secure modes", () => {
    const { logger, logPath } = createDaemonProcessLogger(dir, false);
    logger.info("hostile\nmessage", { header: "spoof", agentId: "a1" });
    const lines = fs.readFileSync(logPath, "utf8").trimEnd().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      header: "@alook/daemon",
      level: "info",
      message: "hostile\nmessage",
      fields: { header: "spoof", agentId: "a1" },
    });
    if (process.platform !== "win32") {
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(logPath).mode & 0o777).toBe(0o600);
    }
  });

  it("keeps active and rotated generations within the hard cap", () => {
    const { logger, logPath } = createDaemonProcessLogger(dir, false);
    const payload = "x".repeat(256 * 1024);
    for (let i = 0; i < 80; i++) logger.info("chunk", { payload, i });
    for (const file of [logPath, `${logPath}.1`]) {
      if (!fs.existsSync(file)) continue;
      expect(fs.statSync(file).size).toBeLessThanOrEqual(DAEMON_LOG_MAX_BYTES);
      if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  it("removes legacy oversized active and rotated generations before startup", () => {
    const logPath = path.join(dir, "daemon.log");
    fs.writeFileSync(logPath, "");
    fs.writeFileSync(`${logPath}.1`, "");
    fs.truncateSync(logPath, DAEMON_LOG_MAX_BYTES + 1);
    fs.truncateSync(`${logPath}.1`, DAEMON_LOG_MAX_BYTES + 1);

    createDaemonProcessLogger(dir, false);

    expect(fs.statSync(logPath).size).toBeLessThanOrEqual(DAEMON_LOG_MAX_BYTES);
    expect(fs.existsSync(`${logPath}.1`)).toBe(false);
    expect(fs.readFileSync(logPath, "utf8")).toContain("oversize daemon log generation removed");
  });

  it("drops an oversize event whole and records only one bounded warning", () => {
    const { logger, logPath } = createDaemonProcessLogger(dir, false);
    const payload = "x".repeat(DAEMON_LOG_MAX_BYTES);
    logger.info("oversize", { payload });
    logger.info("oversize", { payload });
    const lines = fs.readFileSync(logPath, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
    expect(lines).toEqual([expect.objectContaining({ message: "daemon log record dropped: oversize" })]);
  });

  it("records a safe startup and runtime probe summary", () => {
    const { logger, logPath } = createDaemonProcessLogger(dir, false);
    logDaemonStartup(logger, {
      machineId: "machine-1",
      machineKey: "cmk_must_not_log",
      daemonVersion: "1.2.3",
      runtimeReport: [
        { id: "claude", status: "healthy", version: "4", lastError: "secret healthy detail" },
        { id: "codex", status: "unhealthy", lastError: "secret failure detail" },
      ],
    } as PreparedDaemon);

    const record = JSON.parse(fs.readFileSync(logPath, "utf8").trim());
    expect(record).toMatchObject({
      level: "info",
      message: "daemon startup",
      fields: {
        machineId: "machine-1",
        version: "1.2.3",
        healthyRuntimeIds: ["claude"],
        unhealthyRuntimeIds: ["codex"],
      },
    });
    expect(JSON.stringify(record)).not.toContain("cmk_must_not_log");
    expect(JSON.stringify(record)).not.toContain("secret");
  });

  it("records only URL protocols when the daemon is up", () => {
    const { logger, logPath } = createDaemonProcessLogger(dir, false);
    logDaemonUp(
      logger,
      "http://user:password@127.0.0.1:1234/proxy?token=proxy-secret",
      "wss://control.example/ws?access_token=control-secret",
    );

    const record = JSON.parse(fs.readFileSync(logPath, "utf8").trim());
    expect(record).toMatchObject({
      message: "daemon up",
      fields: { proxyProtocol: "http", controlProtocol: "wss" },
    });
    expect(JSON.stringify(record)).not.toContain("password");
    expect(JSON.stringify(record)).not.toContain("secret");
    expect(JSON.stringify(record)).not.toContain("control.example");
  });

  it("wires one diagnostic lifecycle and starts unresolved recovery without blocking ready", async () => {
    resetDiagnosticHarness();
    vi.useFakeTimers();
    const listenersBefore = processListenerSnapshot();
    const events: string[] = [];
    const daemonHarness = installDaemonHarness(dir);
    runnerDiagnosticHarness.recover.mockImplementation(() => {
      events.push("recover");
      return new Promise<void>(() => {});
    });
    const readyError = new Error("stop after ready receipt");
    const prepared = preparedDaemon(dir);

    try {
      await expect(runPreparedDaemon(prepared, {
        foreground: false,
        releaseOwnership: vi.fn(),
        onReady: () => {
          events.push("ready");
          throw readyError;
        },
      })).rejects.toBe(readyError);

      expect(runnerDiagnosticHarness.createTransport).toHaveBeenCalledOnce();
      expect(runnerDiagnosticHarness.createTransport).toHaveBeenCalledWith({
        serverUrl: prepared.serverUrl,
        machineKey: prepared.machineKey,
      });
      expect(runnerDiagnosticHarness.createCoordinator).toHaveBeenCalledOnce();
      expect(runnerDiagnosticHarness.createCoordinator).toHaveBeenCalledWith(expect.objectContaining({
        machineDir: prepared.daemonDir,
        transport: runnerDiagnosticHarness.transport,
        buildBundle: expect.any(Function),
        logger: expect.any(Object),
      }));
      expect(daemonHarness.state.options?.onDiagnosticSources).toEqual(expect.any(Function));
      expect(daemonHarness.state.options?.handleDiagnosticCommand).toEqual(expect.any(Function));
      expect(daemonHarness.state.options?.reportDiagnosticFailure).toEqual(expect.any(Function));
      expect(events).toEqual(["recover", "ready"]);

      const command = {
        type: "diagnostics:collect",
        reportId: "dbr_0123456789abcdef",
        agentId: "bot_1",
        fromMs: 1_700_000_000_000,
        deadlineAt: 1_700_087_000_000,
      };
      await (daemonHarness.state.options?.handleDiagnosticCommand as (value: typeof command) => Promise<void>)(command);
      expect(runnerDiagnosticHarness.collect).toHaveBeenCalledWith(command);
      await (daemonHarness.state.options?.reportDiagnosticFailure as (value: { reportId: string; failureCode: string }) => Promise<void>)({
        reportId: command.reportId,
        failureCode: "diagnostics_unavailable",
      });
      expect(runnerDiagnosticHarness.fail).toHaveBeenCalledWith(
        command.reportId,
        "diagnostics_unavailable",
      );
    } finally {
      removeNewProcessListeners(listenersBefore);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("exports projected native-liveness diagnostics and FSM timestamps through the runner bundle seam", async () => {
    resetDiagnosticHarness();
    vi.useFakeTimers();
    const listenersBefore = processListenerSnapshot();
    const daemonHarness = installDaemonHarness(dir);
    const traceSink = createRotatingFileSink(path.join(dir, "fsm-trace.jsonl"), 1024 * 1024, {
      mode: 0o600,
      hardMaxBytes: true,
    });
    daemonHarness.fsmTraceSource.openSnapshot.mockImplementation(() => traceSink.openSnapshot());
    const eventTime = 1_700_000_001_000;
    traceSink.write(JSON.stringify({
      recordKind: "turn_span",
      agentId: "bot_1",
      event: "turn_begin",
      effects: [],
      nowMs: eventTime + 1,
      timeIso: new Date(eventTime + 1).toISOString(),
      traceTurnId: "turn-1",
      daemonTurnOrdinal: 1,
      spawnOrdinal: 1,
      turnOrdinal: 1,
      launchIdSnapshot: null,
    }));
    traceSink.write(JSON.stringify({
      recordKind: "fsm",
      agentId: "bot_1",
      event: "runtime_signal",
      status: "idle",
      turnActive: false,
      inbox: 0,
      lastDeliverAt: null,
      lastProgressAt: eventTime,
      lastNativeActivityAt: eventTime - 10,
      lastNativeActivityKind: "backend_turn_started",
      runtimePhase: "inference",
      backendTurnId: "native-turn-7",
      turnSilenceBudgetMs: 360_000,
      nativeDeadlineAt: eventTime + 360_000,
      recoveryExtensionsUsed: 1,
      idleSince: eventTime,
      resetting: false,
      resettingSince: null,
      stoppingSince: null,
      deliveryPhase: "idle",
      effects: [],
      nowMs: eventTime,
      timeIso: new Date(eventTime).toISOString(),
      sinceProgressMs: 0,
      sinceNativeActivityMs: 10,
      sinceDeliverMs: null,
      sinceStoppingMs: null,
    }));
    fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify({
      writtenAt: eventTime,
      agents: [{
        agentId: "bot_1",
        status: "idle",
        derivedActivity: "idle",
        turnActive: false,
        inbox: 0,
        sinceProgressMs: 0,
        stoppingSince: null,
      }],
    }));
    const readyError = new Error("stop after ready receipt");

    try {
      await expect(runPreparedDaemon(preparedDaemon(dir), {
        foreground: false,
        releaseOwnership: vi.fn(),
        onReady: () => { throw readyError; },
      })).rejects.toBe(readyError);

      const coordinatorArgs = runnerDiagnosticHarness.createCoordinator.mock.calls[0]?.[0] as {
        buildBundle: (args: {
          command: {
            type: "diagnostics:collect";
            reportId: string;
            agentId: string;
            fromMs: number;
            deadlineAt: number;
          };
          outputPath: string;
        }) => Promise<unknown>;
      };
      const outputPath = path.join(dir, "runner-report.ndjson.gz");
      await coordinatorArgs.buildBundle({
        command: {
          type: "diagnostics:collect",
          reportId: "dbr_0123456789abcdef",
          agentId: "bot_1",
          fromMs: eventTime - 1,
          deadlineAt: eventTime + 87_000_000,
        },
        outputPath,
      });
      const rows = gunzipSync(fs.readFileSync(outputPath)).toString("utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));

      const fsmRows = rows.filter((row) => row.recordType === "fsm");
      expect(fsmRows).toEqual([
        expect.objectContaining({
          recordKind: "fsm",
          agentId: "bot_1",
          event: "runtime_signal",
          nowMs: eventTime,
          timeMs: eventTime,
          lastNativeActivityAt: eventTime - 10,
          lastNativeActivityKind: "backend_turn_started",
          runtimePhase: "inference",
          backendTurnId: "native-turn-7",
          turnSilenceBudgetMs: 360_000,
          nativeDeadlineAt: eventTime + 360_000,
          recoveryExtensionsUsed: 1,
          sinceNativeActivityMs: 10,
        }),
        expect.objectContaining({
          recordKind: "turn_span",
          agentId: "bot_1",
          event: "turn_begin",
          nowMs: eventTime + 1,
          timeMs: eventTime + 1,
        }),
      ]);
      expect(rows.at(-1)).toMatchObject({
        recordType: "bundle_footer",
        counts: { status: 1, fsm: 2 },
      });
    } finally {
      removeNewProcessListeners(listenersBefore);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("observes a rejected fire-and-observe recovery through the safe logger", async () => {
    resetDiagnosticHarness();
    vi.useFakeTimers();
    const listenersBefore = processListenerSnapshot();
    installDaemonHarness(dir);
    runnerDiagnosticHarness.recover.mockRejectedValue(
      new Error("recovery failed cmk_PRIVATE_RECOVERY_KEY"),
    );
    const readyError = new Error("stop after ready receipt");

    try {
      await expect(runPreparedDaemon(preparedDaemon(dir), {
        foreground: false,
        releaseOwnership: vi.fn(),
        onReady: () => { throw readyError; },
      })).rejects.toBe(readyError);
      await Promise.resolve();
      await Promise.resolve();

      const records = fs.readFileSync(path.join(dir, "daemon.log"), "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(records).toContainEqual(expect.objectContaining({
        level: "warn",
        message: "diagnostic recovery failed",
        fields: expect.objectContaining({ errorClass: "Error" }),
      }));
      expect(JSON.stringify(records)).not.toContain("cmk_PRIVATE_RECOVERY_KEY");
    } finally {
      removeNewProcessListeners(listenersBefore);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("shuts down the coordinator before the daemon process exits", async () => {
    resetDiagnosticHarness();
    vi.useFakeTimers();
    const listenersBefore = processListenerSnapshot();
    const events: string[] = [];
    installDaemonHarness(dir, events);
    runnerDiagnosticHarness.shutdown.mockImplementation(async () => { events.push("coordinator-shutdown"); });
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    let ready!: () => void;
    const readyPromise = new Promise<void>((resolve) => { ready = resolve; });

    try {
      let sigtermRegisteredAtAccept = false;
      let sigintRegisteredAtAccept = false;
      let createDaemonResolvedAtAccept = true;
      let resolvedCreateDaemon = false;
      const originalCreateDaemon = runnerDaemonHarness.create.getMockImplementation();
      runnerDaemonHarness.create.mockImplementation(async (options) => {
        const result = await originalCreateDaemon!(options);
        resolvedCreateDaemon = true;
        return result;
      });
      void runPreparedDaemon(preparedDaemon(dir), {
        foreground: false,
        releaseOwnership: vi.fn(),
        onAccepted: () => {
          const originalTerm = listenersBefore.get("SIGTERM")!;
          const originalInt = listenersBefore.get("SIGINT")!;
          sigtermRegisteredAtAccept = process.listeners("SIGTERM").some((l) => !originalTerm.has(l));
          sigintRegisteredAtAccept = process.listeners("SIGINT").some((l) => !originalInt.has(l));
          createDaemonResolvedAtAccept = resolvedCreateDaemon;
        },
        onReady: ready,
      });
      await readyPromise;
      expect(sigtermRegisteredAtAccept).toBe(true);
      expect(sigintRegisteredAtAccept).toBe(true);
      expect(createDaemonResolvedAtAccept).toBe(false);
      const original = listenersBefore.get("SIGTERM")!;
      const signalHandler = (process.listeners("SIGTERM") as Array<(...args: never[]) => unknown>)
        .find((listener) => !original.has(listener));
      expect(signalHandler).toEqual(expect.any(Function));
      signalHandler!();
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));

      expect(runnerDiagnosticHarness.shutdown).toHaveBeenCalledOnce();
      expect(events).toEqual(["coordinator-shutdown", "daemon-stop"]);
      const shutdownLogLines = fs.readFileSync(path.join(dir, "daemon.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { message?: string; fields?: { kind?: string } });
      expect(shutdownLogLines.find((r) => r.message === "shutting down…")?.fields?.kind).toBe("stop");
    } finally {
      removeNewProcessListeners(listenersBefore);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it.each(["onSelfSleep", "onStopRequested"] as const)("routes %s through the existing ordered successful shutdown", async (callback) => {
    resetDiagnosticHarness();
    vi.useFakeTimers();
    const listenersBefore = processListenerSnapshot();
    const events: string[] = [];
    const daemonHarness = installDaemonHarness(dir, events);
    runnerDiagnosticHarness.shutdown.mockImplementation(async () => { events.push("coordinator-shutdown"); });
    const releaseOwnership = vi.fn(() => { events.push("ownership-release"); });
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {
      events.push("process-exit");
      return undefined;
    }) as never);
    exit.mockClear();
    let ready!: () => void;
    const readyPromise = new Promise<void>((resolve) => { ready = resolve; });

    try {
      void runPreparedDaemon(preparedDaemon(dir), {
        foreground: false,
        releaseOwnership,
        onReady: ready,
      });
      await readyPromise;

      const requestStop = daemonHarness.state.options?.[callback] as (() => void) | undefined;
      expect(requestStop).toEqual(expect.any(Function));
      expect(runnerSelfUpdateHarness.lastStopSignal?.aborted).toBe(false);
      requestStop!();
      expect(runnerSelfUpdateHarness.lastStopSignal?.aborted).toBe(true);
      if (callback === "onStopRequested") requestStop!();
      await vi.waitFor(() => {
        expect(events).toEqual([
          "coordinator-shutdown",
          "daemon-stop",
          "ownership-release",
          "process-exit",
        ]);
      });
      expect(exit).toHaveBeenCalledWith(0);
      const records = fs.readFileSync(path.join(dir, "daemon.log"), "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
      if (callback === "onSelfSleep") {
        expect(records).toContainEqual(expect.objectContaining({
          level: "info",
          message: "daemon self-sleep threshold reached",
        }));
      }
      expect(runnerDiagnosticHarness.shutdown).toHaveBeenCalledOnce();
      expect(releaseOwnership).toHaveBeenCalledOnce();
    } finally {
      removeNewProcessListeners(listenersBefore);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("maps collection errors to fixed PATCH codes without leaking a rejection to createDaemon", async () => {
    resetDiagnosticHarness();
    vi.useFakeTimers();
    const listenersBefore = processListenerSnapshot();
    const daemonHarness = installDaemonHarness(dir);
    const readyError = new Error("stop after ready receipt");
    const command = {
      type: "diagnostics:collect",
      reportId: "dbr_0123456789abcdef",
      agentId: "bot_1",
      fromMs: 1_700_000_000_000,
      deadlineAt: 1_700_087_000_000,
    };

    try {
      await expect(runPreparedDaemon(preparedDaemon(dir), {
        foreground: false,
        releaseOwnership: vi.fn(),
        onReady: () => { throw readyError; },
      })).rejects.toBe(readyError);
      const handle = daemonHarness.state.options?.handleDiagnosticCommand as
        (value: typeof command) => Promise<void>;

      runnerDiagnosticHarness.collect.mockRejectedValueOnce(
        Object.assign(new Error("bundle is too large"), { code: "bundle_too_large" }),
      );
      await expect(handle(command)).resolves.toBeUndefined();
      expect(runnerDiagnosticHarness.fail).toHaveBeenLastCalledWith(
        command.reportId,
        "bundle_too_large",
      );

      runnerDiagnosticHarness.collect.mockRejectedValueOnce(new Error("ordinary collection failure"));
      await expect(handle(command)).resolves.toBeUndefined();
      expect(runnerDiagnosticHarness.fail).toHaveBeenLastCalledWith(
        command.reportId,
        "collection_failed",
      );
      expect(runnerDiagnosticHarness.fail).not.toHaveBeenCalledWith(
        command.reportId,
        "diagnostics_unavailable",
      );
    } finally {
      removeNewProcessListeners(listenersBefore);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  async function runAuthRejectionScenario(
    machineId: string,
    payload?: { reason?: "machine_deleted"; deletedBotIds?: string[] },
  ) {
    resetDiagnosticHarness();
    const listenersBefore = processListenerSnapshot();
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-runner-auth-"));
    const daemonDir = path.join(baseDir, "daemons", machineId);
    const credPath = path.join(baseDir, "daemons", `${machineId}.credential.json`);
    const cascadeBotDir = path.join(baseDir, "bot_deleted_1");
    fs.mkdirSync(daemonDir, { recursive: true });
    fs.mkdirSync(cascadeBotDir, { recursive: true });
    fs.writeFileSync(credPath, JSON.stringify({ credential: "cmk_PRIVATE_RUNNER_KEY", machineId }));
    fs.writeFileSync(path.join(daemonDir, "fsm-trace.jsonl"), "{}\n");
    fs.writeFileSync(path.join(cascadeBotDir, "memory.md"), "mem\n");

    const daemonHarness = installDaemonHarness(daemonDir);
    const releaseOwnership = vi.fn();
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    let ready!: () => void;
    const readyPromise = new Promise<void>((resolve) => { ready = resolve; });

    try {
      void runPreparedDaemon({
        ...preparedDaemon(daemonDir),
        machineId,
        baseDir,
        daemonDir,
        statusFilePath: path.join(daemonDir, "status.json"),
      }, { foreground: false, releaseOwnership, onReady: ready });
      await readyPromise;

      const onAuthRejected = daemonHarness.state.options?.onAuthRejected as
        ((info?: { reason?: "machine_deleted" | "auth_401_verified"; deletedBotIds?: string[] }) => void) | undefined;
      expect(onAuthRejected).toEqual(expect.any(Function));
      onAuthRejected!(payload);
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
      const logger = daemonHarness.state.options?.logger as { info: (m: string) => void } | undefined;
      logger?.info("late log after auth rejection");
      return {
        releaseOwnership,
        daemonDirExists: fs.existsSync(daemonDir),
        daemonLogExists: fs.existsSync(path.join(daemonDir, "daemon.log")),
        credExists: fs.existsSync(credPath),
        cascadeBotExists: fs.existsSync(cascadeBotDir),
      };
    } finally {
      removeNewProcessListeners(listenersBefore);
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  }

  it("purges daemons/<machineId>, credential, and cascade bots on machine_deleted", async () => {
    const result = await runAuthRejectionScenario("cm_delete_runner_123", {
      reason: "machine_deleted",
      deletedBotIds: ["bot_deleted_1"],
    });
    expect(result.releaseOwnership).toHaveBeenCalledOnce();
    expect(result.daemonDirExists).toBe(false);
    expect(result.daemonLogExists).toBe(false);
    expect(result.credExists).toBe(false);
    expect(result.cascadeBotExists).toBe(false);
  });

  it("closes daemonLogSource BEFORE handleAuthRejectedPostStop runs on machine_deleted (Windows daemon.log handle safety)", async () => {
    resetDiagnosticHarness();
    const listenersBefore = processListenerSnapshot();
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-runner-logclose-"));
    const machineId = "cm_logclose_1234";
    const daemonDir = path.join(baseDir, "daemons", machineId);
    const credPath = path.join(baseDir, "daemons", `${machineId}.credential.json`);
    fs.mkdirSync(daemonDir, { recursive: true });
    fs.writeFileSync(credPath, JSON.stringify({ credential: "cmk_PRIVATE_RUNNER_KEY", machineId }));
    // Hold daemon.launch.lock so handleAuthRejectedPostStop emits a warn() if log sink were still open.
    fs.writeFileSync(path.join(daemonDir, "daemon.launch.lock"), JSON.stringify({
      pid: process.pid, machineId, startedAt: new Date().toISOString(), ownerToken: "busy_lock_tok",
    }));
    const daemonHarness = installDaemonHarness(daemonDir);
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    let ready!: () => void;
    const readyPromise = new Promise<void>((resolve) => { ready = resolve; });
    try {
      void runPreparedDaemon({
        ...preparedDaemon(daemonDir),
        machineId,
        baseDir,
        daemonDir,
        statusFilePath: path.join(daemonDir, "status.json"),
      }, { foreground: false, releaseOwnership: vi.fn(), onReady: ready });
      await readyPromise;
      const onAuthRejected = daemonHarness.state.options?.onAuthRejected as
        ((info?: { reason?: "machine_deleted" | "auth_401_verified" }) => void) | undefined;
      onAuthRejected!({ reason: "machine_deleted" });
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
      const logContent = fs.readFileSync(path.join(daemonDir, "daemon.log"), "utf8");
      // Because daemonLogSource.close() ran BEFORE handleAuthRejectedPostStop, the post-stop degraded warning is NOT written to daemon.log.
      expect(logContent).not.toContain("auth_rejected post-stop");
    } finally {
      removeNewProcessListeners(listenersBefore);
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it("preserves daemons/<machineId> and credential on plain AUTH_REJECTED (reconnect/revocation)", async () => {
    const result = await runAuthRejectionScenario("cm_revoke_runner_123");
    expect(result.daemonDirExists).toBe(true);
    expect(result.credExists).toBe(true);
    expect(result.cascadeBotExists).toBe(true);
  });

  it("enforces rotation safety in handleAuthRejectedPostStop: never purges rotated creds or auth_401_verified", () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-auth-rot-"));
    try {
      const machineId = "cm_rotate_safe_01";
      const daemonsRoot = path.join(baseDir, "daemons");
      fs.mkdirSync(path.join(daemonsRoot, machineId), { recursive: true });
      const credPath = path.join(daemonsRoot, `${machineId}.credential.json`);

      // 1) Rotated key on disk -> skip purge!
      fs.writeFileSync(credPath, JSON.stringify({
        schemaVersion: 1,
        credential: "cmk_NEW_ROTATED_KEY",
        machineId,
        ownerUserId: "u_alice",
        serverUrl: "https://alook.ai",
        wsUrl: "wss://alook.ai/api/ws/community-daemon",
        daemonVersion: "0.1.114",
      }));
      expect(handleAuthRejectedPostStop({
        baseDir,
        machineId,
        machineKey: "cmk_OLD_STALE_KEY",
        ownerUserId: "u_alice",
        installSource: "managed-slot",
        pid: process.pid,
        info: { reason: "machine_deleted" },
      })).toBe("skipped_rotated_or_mismatched");
      expect(fs.existsSync(credPath)).toBe(true);

      // 2) Matching key + mismatched owner -> skip purge!
      expect(handleAuthRejectedPostStop({
        baseDir,
        machineId,
        machineKey: "cmk_NEW_ROTATED_KEY",
        ownerUserId: "u_bob",
        installSource: "managed-slot",
        pid: process.pid,
        info: { reason: "machine_deleted" },
      })).toBe("skipped_rotated_or_mismatched");
      expect(fs.existsSync(credPath)).toBe(true);

      // 3) auth_401_verified with matching key + owner -> preserve credentials cleanly without purging!
      const warn = vi.fn();
      expect(handleAuthRejectedPostStop({
        baseDir,
        machineId,
        machineKey: "cmk_NEW_ROTATED_KEY",
        ownerUserId: "u_alice",
        installSource: "managed-slot",
        pid: process.pid,
        info: { reason: "auth_401_verified" },
        log: { warn },
      })).toBe("kept_auth_401_credentials");
      expect(fs.existsSync(credPath)).toBe(true);
      expect(warn).toHaveBeenCalledWith(
        "auth_401_verified post-stop kept credentials intact (rotation-safe)",
        expect.objectContaining({ machineId, installSource: "managed-slot" }),
      );
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it("R4: handleAuthRejectedPostStop surfaces skipped_lock_busy and purged_deleted_partial_fail with structured warnings", () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-auth-r4-"));
    try {
      const busyId = "cm_busy_auth_01";
      const daemonsRoot = path.join(baseDir, "daemons");
      const busyDir = path.join(daemonsRoot, busyId);
      fs.mkdirSync(busyDir, { recursive: true });
      fs.writeFileSync(path.join(daemonsRoot, `${busyId}.credential.json`), JSON.stringify({
        schemaVersion: 1,
        credential: "cmk_busy_key",
        machineId: busyId,
        ownerUserId: "u_alice",
      }));
      // Hold an active launch lock for current process so acquireLaunchLock fails with busy.
      fs.writeFileSync(path.join(busyDir, "daemon.launch.lock"), JSON.stringify({
        pid: process.pid,
        machineId: busyId,
        startedAt: new Date(Date.now() - Math.floor(process.uptime() * 1000)).toISOString(),
        ownerToken: "tok_busy_holder",
      }));
      const warn = vi.fn();
      const busyOutcome = handleAuthRejectedPostStop({
        baseDir,
        machineId: busyId,
        machineKey: "cmk_busy_key",
        ownerUserId: "u_alice",
        installSource: "managed-slot",
        pid: process.pid,
        info: { reason: "machine_deleted" },
        maxLockAttempts: 2,
        lockRetryDelayMs: 5,
        log: { warn },
      });
      expect(busyOutcome).toBe("skipped_lock_busy");
      expect(warn).toHaveBeenCalledWith(
        "auth_rejected post-stop skipped because launch lock was busy",
        expect.objectContaining({ machineId: busyId, reason: "machine_deleted" }),
      );

      if (process.platform !== "win32") {
        const pfId = "cm_pf_auth_02";
        const pfDir = path.join(daemonsRoot, pfId);
        const lockedSub = path.join(pfDir, "locked_sub");
        fs.mkdirSync(lockedSub, { recursive: true });
        fs.writeFileSync(path.join(lockedSub, "stuck.log"), "x");
        const credPath = path.join(daemonsRoot, `${pfId}.credential.json`);
        fs.writeFileSync(credPath, JSON.stringify({
          schemaVersion: 1,
          credential: "cmk_pf_key",
          machineId: pfId,
          ownerUserId: "u_alice",
        }));
        fs.chmodSync(lockedSub, 0o500);
        const pfWarn = vi.fn();
        try {
          const pfOutcome = handleAuthRejectedPostStop({
            baseDir,
            machineId: pfId,
            machineKey: "cmk_pf_key",
            ownerUserId: "u_alice",
            installSource: "managed-slot",
            pid: process.pid,
            info: { reason: "machine_deleted" },
            log: { warn: pfWarn },
          });
          expect(pfOutcome).toBe("purged_deleted_partial_fail");
          // Credential MUST still be unlinked first while launch.lock was held!
          expect(fs.existsSync(credPath)).toBe(false);
          expect(fs.existsSync(path.join(pfDir, "daemon.launch.lock"))).toBe(false);
          expect(pfWarn).toHaveBeenCalledWith(
            "deleted machine storage cleanup partial failure",
            expect.objectContaining({ machineId: pfId }),
          );
        } finally {
          fs.chmodSync(lockedSub, 0o700);
        }
      }
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it("clears auto-update circuit breaker on manual handleSelfUpdate and wires auto-update scheduler", async () => {
    resetDiagnosticHarness();
    vi.useFakeTimers();
    const listenersBefore = processListenerSnapshot();
    const daemonHarness = installDaemonHarness(dir);
    writeAutoUpdateState(dir, {
      schemaVersion: 1,
      failedVersion: "2.0.0",
      failedAttempts: 2,
      blockedVersion: "2.0.0",
    });
    const readyError = new Error("stop after ready");
    try {
      await expect(runPreparedDaemon({
        ...preparedDaemon(dir),
        machineId: "cm_runner_auto_1",
        installSource: "managed-slot",
        autoUpdate: true,
      }, {
        foreground: false,
        releaseOwnership: vi.fn(),
        onReady: () => { throw readyError; },
      })).rejects.toBe(readyError);

      expect(isAutoUpdateVersionBlocked(readAutoUpdateState(dir), "2.0.0")).toBe(true);
      const handleSelfUpdate = daemonHarness.state.options?.handleSelfUpdate as (() => void) | undefined;
      expect(handleSelfUpdate).toEqual(expect.any(Function));
      handleSelfUpdate!();
      expect(isAutoUpdateVersionBlocked(readAutoUpdateState(dir), "2.0.0")).toBe(false);
    } finally {
      removeNewProcessListeners(listenersBefore);
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
});
