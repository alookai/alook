import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { ChildProcess } from "node:child_process";
import type { AgentMessage, BuiltinBackendSpecs } from "@alook/agent-driver";
import type { PreparedExecutionResource } from "@alook/agent-driver/host";
import { createBuiltinAgentDriverRegistry } from "@alook/agent-driver/adapter-author";
import { createFakeAgentDriverHost } from "@alook/agent-driver/testing";
import { CodexDriver } from "../../agent-driver/src/adapters/codex/index.js";
import { LogicalAgentSession } from "../../agent-driver/src/controller/logical-session.js";
import { AgentProcessManager } from "./manager-runtime.js";
import type { HostLaunchContext } from "./host-context.js";

function fakeProcess() {
  return Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: new PassThrough(),
    pid: undefined,
    exitCode: null,
    signalCode: null,
    kill: vi.fn(() => true),
  }) as unknown as ChildProcess & { stdout: PassThrough; stderr: PassThrough; stdin: PassThrough };
}

async function flushEvents(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await Promise.resolve();
}

describe("raw adapter → public session → manager root lease", () => {
  it.each(["crash", "stall", "idle_crash", "idle_stop", "owner_stop", "shutdown", "crash_then_owner_stop"] as const)(
    "preserves active interruption evidence across LogicalSession terminal ordering: %s",
    async cause => {
      let now = 0;
      let releaseCleanup!: () => void;
      const cleanupGate = new Promise<void>(resolve => { releaseCleanup = resolve; });
      const host = createFakeAgentDriverHost();
      const children = [fakeProcess(), fakeProcess()];
      const release = vi.fn(() => cleanupGate);
      const sessions = children.map((child, index) => {
        const adapter = new CodexDriver();
        vi.spyOn(adapter, "spawn").mockResolvedValue({ process: child });
        return new LogicalAgentSession<BuiltinBackendSpecs, "codex-cli">(
          "codex-cli", { model: { kind: "default" }, mode: "default" },
          { workingDirectory: process.cwd(), instructions: "", launchId: `recovery-${index}` },
          adapter, createBuiltinAgentDriverRegistry().get("codex-cli").capabilities, host,
          {
            environmentLayers: {
              base: {}, hostStatic: {}, identityProtected: {}, platformProtected: {},
              runtimeProtected: {}, networkProtected: {}, credentialSensitive: {},
            },
            release: index === 0 ? release : async () => {},
          },
          100,
        );
      });
      const starts = sessions.map(session => vi.spyOn(session, "start"));
      let nextSession = 0;
      const factory = vi.fn(() => sessions[nextSession++]!);
      const trace: Array<{ event?: string; turnActive?: boolean }> = [];
      const manager = new AgentProcessManager({
        driverFor: () => ({ id: "codex-cli" }),
        baseContextFor: (agentId) => ({ agentId, workingDirectory: process.cwd(), standingPrompt: "", config: {} }),
        sessionFactory: factory,
        now: () => now,
        tickIntervalMs: 5,
        idleTimeoutMs: 100,
        onFsmTransition: row => trace.push(row),
      });
      const raw = async (index: number, value: object) => {
        children[index]!.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);
        await flushEvents();
      };
      const establish = async (index: number) => {
        await flushEvents();
        await raw(index, { id: 2, result: { thread: { id: `thread-${index}` } } });
        await raw(index, { method: "turn/started", params: {
          threadId: `thread-${index}`, turn: { id: `turn-${index}`, status: "inProgress" },
        } });
        expect(manager.snapshot().agents.a1.turnActive).toBe(true);
      };
      let stop: Promise<void> | undefined;
      try {
        manager.register("a1");
        manager.deliver("a1", { id: "work", text: "unfinished work" });
        await establish(0);
        if (cause === "idle_crash" || cause === "idle_stop") {
          await raw(0, { method: "turn/completed", params: {
            threadId: "thread-0", turn: { id: "turn-0", status: "completed" },
          } });
          expect(manager.snapshot().agents.a1.turnActive).toBe(false);
        }
        if (cause === "stall" || cause === "idle_stop") {
          manager.start();
          now = cause === "stall" ? 1_000_000 : 200;
        } else if (cause === "owner_stop") {
          stop = manager.stop("a1");
        } else if (cause === "shutdown") {
          stop = manager.stopAll();
        } else {
          children[0]!.emit("exit", 1, "SIGKILL");
        }
        await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
        expect(trace.some(row => row.event === "turn_end" && row.turnActive === false)).toBe(true);
        expect(sessions[0]!.snapshot().activeTurn).toBeUndefined();
        expect(manager.snapshot().agents.a1.turnActive).toBe(false);
        expect(factory).toHaveBeenCalledOnce();
        if (cause === "crash_then_owner_stop") stop = manager.stop("a1");

        releaseCleanup();
        await sessions[0]!.closed;
        await stop;
        await flushEvents();
        if (cause === "crash" || cause === "stall") {
          await vi.waitFor(() => expect(factory).toHaveBeenCalledTimes(2));
          expect(starts[1]).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: expect.stringContaining("[System Recovery]") }));
          if (cause === "stall") expect(manager.snapshot().agents.a1.stalledSessionId).toBe("thread-0");
          await establish(1);
          if (cause === "stall") now += 1_000_000;
          else children[1]!.emit("exit", 1, "SIGKILL");
          await sessions[1]!.closed;
          await flushEvents();
          expect(factory).toHaveBeenCalledTimes(2);
          expect(manager.snapshot().agents.a1.status).toBe("idle");
        } else {
          expect(factory).toHaveBeenCalledOnce();
        }
      } finally {
        releaseCleanup();
        await manager.stopAll();
        await Promise.all(sessions.map(session => session.stop({ reason: "shutdown", forceAfterMs: 10 })));
      }
    },
  );

  it("starts a fresh native turn on the persistent lane after delayed completed-turn tool results", async () => {
    const adapter = new CodexDriver();
    const child = fakeProcess();
    const spawn = vi.spyOn(adapter, "spawn").mockResolvedValue({ process: child });
    const session = new LogicalAgentSession<BuiltinBackendSpecs, "codex-cli">(
      "codex-cli",
      { model: { kind: "default" }, mode: "default" },
      { workingDirectory: process.cwd(), instructions: "", launchId: "late-tool" },
      adapter,
      createBuiltinAgentDriverRegistry().get("codex-cli").capabilities,
      createFakeAgentDriverHost(),
      {
        environmentLayers: {
          base: {}, hostStatic: {}, identityProtected: {}, platformProtected: {},
          runtimeProtected: {}, networkProtected: {}, credentialSensitive: {},
        },
        async release() {},
      },
      100,
    );
    const manager = new AgentProcessManager({
      driverFor: () => ({ id: "codex-cli" }),
      baseContextFor: () => ({
        workingDirectory: process.cwd(), agentId: "a1", standingPrompt: "",
        config: {} as HostLaunchContext["config"], credentialProxy: {} as HostLaunchContext["credentialProxy"],
      }),
      sessionFactory: () => session,
    });
    const writes: string[] = [];
    child.stdin.on("data", chunk => writes.push(chunk.toString()));
    const raw = async (value: unknown) => {
      child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...value as object })}\n`);
      await flushEvents();
    };
    try {
      manager.register("a1");
      manager.deliver("a1", { id: "one", seq: 1, text: "first" });
      await flushEvents();
      await raw({ id: 2, result: { thread: { id: "root-thread" } } });
      await raw({ method: "turn/started", params: {
        threadId: "root-thread", turn: { id: "first-native-turn", status: "inProgress" },
      } });
      const firstTurn = session.snapshot().activeTurn?.turnId;
      await raw({ method: "item/started", params: {
        threadId: "root-thread", turnId: "first-native-turn", item: { id: "slow-tool", type: "commandExecution" },
      } });
      await raw({ method: "turn/completed", params: {
        threadId: "root-thread", turn: { id: "first-native-turn", status: "completed" },
      } });
      for (let duplicate = 0; duplicate < 2; duplicate++) {
        await raw({ method: "item/completed", params: {
          threadId: "root-thread", turnId: "first-native-turn",
          item: { id: "slow-tool", type: "commandExecution", status: "completed", exitCode: 0 },
        } });
      }
      expect(session.snapshot()).toMatchObject({ state: "idle", activeTurn: undefined });
      expect(manager.snapshot().agents.a1).toMatchObject({ turnActive: false, execution: { lease: { state: "none" } } });

      manager.deliver("a1", { id: "two", seq: 2, text: "next unread wake" });
      await flushEvents();
      expect(writes.map(line => JSON.parse(line)).filter(message => message.method?.startsWith("turn/")))
        .toEqual([expect.objectContaining({ method: "turn/start", params: {
          threadId: "root-thread", input: [{ type: "text", text: "next unread wake" }],
        } })]);
      await raw({ method: "turn/started", params: {
        threadId: "root-thread", turn: { id: "second-native-turn", status: "inProgress" },
      } });
      const secondTurn = session.snapshot().activeTurn?.turnId;
      expect(secondTurn).toBeTruthy();
      expect(secondTurn).not.toBe(firstTurn);
      expect(session.snapshot().activeTurn?.commandIds).toEqual(["two"]);
      expect(manager.snapshot().agents.a1).toMatchObject({ turnActive: true, execution: {
        lease: { state: "active", identity: { turnId: secondTurn } },
      } });
      await raw({ method: "turn/completed", params: {
        threadId: "root-thread", turn: { id: "second-native-turn", status: "completed" },
      } });
      expect(session.snapshot().state).toBe("idle");
      expect(spawn).toHaveBeenCalledOnce();
    } finally {
      await manager.stopAll();
      await session.closed;
    }
  });

  it("keeps an explicitly deferred native input through root failure and cleanup, then replays its original input", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-13T07:00:00Z"));
    let now = 0;
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
    const release = vi.fn(() => closeGate);
    const host = createFakeAgentDriverHost();
    const children = [fakeProcess(), fakeProcess()];
    const sessions = children.map((childProcess, index) => {
      const adapter = new CodexDriver();
      vi.spyOn(adapter, "spawn").mockResolvedValue({ process: childProcess });
      const prepared: PreparedExecutionResource = {
        environmentLayers: {
          base: {}, hostStatic: {}, identityProtected: {}, platformProtected: {},
          runtimeProtected: {}, networkProtected: {}, credentialSensitive: {},
        },
        release: index === 0 ? release : async () => {},
      };
      return new LogicalAgentSession<BuiltinBackendSpecs, "codex-cli">(
        "codex-cli", { model: { kind: "default" }, mode: "default" },
        { workingDirectory: process.cwd(), instructions: "", launchId: `delivery-${index}` },
        adapter, createBuiltinAgentDriverRegistry().get("codex-cli").capabilities, host, prepared, 1_000,
      );
    });
    const firstSend = vi.spyOn(sessions[0]!, "send");
    const nextStart = vi.spyOn(sessions[1]!, "start");
    const nextSend = vi.spyOn(sessions[1]!, "send");
    const trace: Array<{ event?: string; status?: string; effects?: string[] }> = [];
    let nextSession = 0;
    const manager = new AgentProcessManager({
      driverFor: () => ({ id: "codex-cli" }),
      baseContextFor: () => ({
        workingDirectory: process.cwd(), agentId: "a1", standingPrompt: "",
        config: {} as HostLaunchContext["config"], credentialProxy: {} as HostLaunchContext["credentialProxy"],
      }),
      sessionFactory: () => sessions[nextSession++]!,
      now: () => now,
      tickIntervalMs: 5,
      stampWakePromptTime: true,
      wakePromptFooter: "native delivery footer",
      onFsmTransition: (row) => trace.push(row),
    });
    const raw = async (index: number, value: unknown) => {
      children[index]!.stdout.write(`${JSON.stringify(value)}\n`);
      await flushEvents();
    };
    try {
      manager.register("a1");
      manager.start();
      manager.deliver("a1", { id: "root-command", seq: 1, text: "root" });
      await flushEvents();
      await raw(0, { jsonrpc: "2.0", id: 2, result: { thread: { id: "root-thread" } } });
      await raw(0, { jsonrpc: "2.0", method: "turn/started", params: {
        threadId: "root-thread", turn: { id: "root-vendor-turn", status: "inProgress" },
      } });
      await raw(0, { jsonrpc: "2.0", method: "item/started", params: {
        threadId: "root-thread", turnId: "root-vendor-turn", item: { id: "compaction", type: "contextCompaction" },
      } });
      manager.deliver("a1", { id: "retry-command", seq: 2, text: "retry", preparedInput: { id: "retry-command", kind: "user", text: "[fixed time] retry\n\nnative delivery footer", sequence: 2, delivery: "next_turn" } });
      await flushEvents();
      expect(firstSend).not.toHaveBeenCalled();
      const original: AgentMessage = manager.snapshot().agents.a1.inbox[0]!.preparedInput!;
      expect(original).toEqual({ id: "retry-command", kind: "user", text: expect.stringMatching(/^\[[^\]]+\] retry\n\nnative delivery footer$/), sequence: 2, delivery: "next_turn" });
      expect(manager.snapshot().agents.a1.pendingAdmissions).toEqual([]);
      expect(sessions[0]!.snapshot().queuedCommands).toEqual([]);

      now = 400_000;
      vi.setSystemTime(new Date("2026-10-13T07:01:00Z"));
      await vi.waitFor(() => {
        expect(manager.snapshot().agents.a1).toMatchObject({ status: "stopping", inbox: [
          { id: "retry-command", seq: 2, text: "retry", preparedInput: original },
        ] });
        expect(release).toHaveBeenCalledOnce();
      });
      expect(sessions[0]!.snapshot().state).toBe("stopping");
      expect(firstSend).not.toHaveBeenCalled();
      expect(nextStart).not.toHaveBeenCalled();
      expect(trace.some((row) => row.event === "turn_end" && row.status === "stopping" && !row.effects?.includes("send"))).toBe(true);

      releaseClose();
      await sessions[0]!.closed;
      await flushEvents();
      expect(nextStart).toHaveBeenCalledExactlyOnceWith(original);
      expect(nextSend).not.toHaveBeenCalled();
      await raw(1, { jsonrpc: "2.0", id: 2, result: { thread: { id: "replacement-thread" } } });
      await raw(1, { jsonrpc: "2.0", method: "turn/started", params: {
        threadId: "replacement-thread", turn: { id: "replacement-vendor-turn", status: "inProgress" },
      } });
      expect(manager.snapshot().agents.a1).toMatchObject({ status: "running", inbox: [], execution: {
        sessionInstanceId: sessions[1]!.sessionInstanceId,
      } });
      await expect(sessions[1]!.send({ ...original, text: "changed retry" })).resolves.toEqual({ status: "rejected", reason: "duplicate_conflict" });
    } finally {
      releaseClose();
      await manager.stopAll();
      vi.useRealTimers();
    }
  });

  it(
    "does not resurrect a closed root lease on post-terminal work, ignores duplicates, and admits follow-up",
    async () => {
    let now = 0;
    const adapter = new CodexDriver();
    const childProcess = fakeProcess();
    vi.spyOn(adapter, "spawn").mockResolvedValue({ process: childProcess });
    const host = createFakeAgentDriverHost();
    const prepared: PreparedExecutionResource = {
      environmentLayers: {
        base: {}, hostStatic: {}, identityProtected: {}, platformProtected: {},
        runtimeProtected: {}, networkProtected: {}, credentialSensitive: {},
      },
      async release() {},
    };
    const session = new LogicalAgentSession<BuiltinBackendSpecs, "codex-cli">(
      "codex-cli",
      { model: { kind: "default" }, mode: "default" },
      { workingDirectory: process.cwd(), instructions: "", launchId: "integration" },
      adapter,
      createBuiltinAgentDriverRegistry().get("codex-cli").capabilities,
      host,
      prepared,
      100,
    );
    const trace: Array<{ event?: string; recordKind?: string }> = [];
    const manager = new AgentProcessManager({
      driverFor: () => ({ id: "codex-cli" }),
      baseContextFor: () => ({
        workingDirectory: process.cwd(),
        agentId: "a1",
        standingPrompt: "",
        config: {} as HostLaunchContext["config"],
        credentialProxy: {} as HostLaunchContext["credentialProxy"],
      }),
      sessionFactory: () => session,
      now: () => now,
      onFsmTransition: (row) => trace.push(row),
    });
    const raw = async (method: string, params: unknown) => {
      childProcess.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
      await flushEvents();
    };

    manager.register("a1");
    manager.deliver("a1", { id: "command-one", text: "work" });
    await flushEvents();
    childProcess.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, result: { thread: { id: "root-thread" } } })}\n`);
    await raw("turn/started", {
      threadId: "root-thread",
      turn: { id: "root-vendor-turn", status: "inProgress" },
    });
    const turnId = session.snapshot().activeTurn?.turnId;
    expect(turnId).toBeTruthy();
    expect(manager.snapshot().agents.a1.execution.lease).toMatchObject({ state: "active", identity: { turnId } });

    now = 10;
    await raw("turn/completed", {
      threadId: "root-thread",
      turn: { id: "root-vendor-turn", status: "completed" },
    });
    expect(manager.snapshot().agents.a1).toMatchObject({ idleSince: 10, turnActive: false });

    now = 20;
    await raw("turn/completed", {
      threadId: "root-thread",
      turn: { id: "root-vendor-turn", status: "completed" },
    });
    await raw("rawResponseItem/completed", { threadId: "child-thread", turnId: "root-vendor-turn" });
    await raw("rawResponseItem/completed", { threadId: "root-thread", turnId: "stale-turn" });
    expect(manager.snapshot().agents.a1).toMatchObject({ idleSince: 10, turnActive: false });

    // Post-terminal work on the closed vendor turn must not resurrect activeTurn or suspect_active.
    now = 30;
    await raw("rawResponseItem/completed", { threadId: "root-thread", turnId: "root-vendor-turn" });
    expect(session.snapshot().state).toBe("idle");
    expect(session.snapshot().activeTurn).toBeUndefined();
    expect(manager.snapshot().agents.a1).toMatchObject({
      idleSince: 10,
      turnActive: false,
      execution: {
        lease: {
          state: "none",
          lastTerminal: { identity: { turnId }, at: 10 },
        },
      },
    });

    // Duplicate turn/completed after terminal stays ignored (single turn_end).
    now = 40;
    await raw("turn/completed", {
      threadId: "root-thread",
      turn: { id: "root-vendor-turn", status: "completed" },
    });
    await raw("turn/completed", {
      threadId: "root-thread",
      turn: { id: "root-vendor-turn", status: "completed" },
    });
    expect(manager.snapshot().agents.a1.execution.lease).toMatchObject({
      state: "none",
      lastTerminal: { identity: { turnId }, at: 10 },
    });
    expect(trace.filter((row) => row.event === "turn_end" && row.recordKind === "fsm"))
      .toHaveLength(1);

    // Subsequent delivery starts and completes cleanly without wedging.
    now = 50;
    manager.deliver("a1", { id: "command-two", text: "follow-up" });
    await flushEvents();
    await raw("turn/started", {
      threadId: "root-thread",
      turn: { id: "root-vendor-turn-2", status: "inProgress" },
    });
    const turnId2 = session.snapshot().activeTurn?.turnId;
    expect(turnId2).toBeTruthy();
    expect(turnId2).not.toBe(turnId);
    expect(manager.snapshot().agents.a1).toMatchObject({
      turnActive: true,
      execution: { lease: { state: "active", identity: { turnId: turnId2 } } },
    });

    now = 60;
    await raw("turn/completed", {
      threadId: "root-thread",
      turn: { id: "root-vendor-turn-2", status: "completed" },
    });
    expect(manager.snapshot().agents.a1).toMatchObject({
      idleSince: 60,
      turnActive: false,
      execution: { lease: { state: "none", lastTerminal: { identity: { turnId: turnId2 }, at: 60 } } },
    });
    expect(trace.filter((row) => row.event === "turn_end" && row.recordKind === "fsm"))
      .toHaveLength(2);

    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
  });
});
