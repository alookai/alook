import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BuiltinBackendId } from "@alook/agent-driver";
import { AgentActivityMessageSchema, type HostAgentActivity, type TurnEndReason } from "@alook/shared";
import { DailyTokenUsageStore } from "./daily-token-usage.js";
import { createDaemonTelemetry } from "../daemon/daemon-telemetry.js";
import { createLogger } from "../logger.js";
import { OpTelemetryBuffer, type DaemonOpEvent } from "./op-telemetry-buffer.js";
import { AgentProcessManager } from "../manager/index.js";
import {
  adaptDaemonSessionForClone,
  type CloneSessionEvent,
  type CloneTurnEndedEvent,
} from "../clones/workspace.js";
import {
  flushCloneEntry,
  handleCloneSessionEvent,
  type ActiveCloneEntry,
  type CloneEventHost,
} from "../clones/runtime-events.js";
import { teardownCloneEntry, type CloneLifecycleHost } from "../clones/runtime-lifecycle.js";

const tempRoots: string[] = [];

function mkRoot(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

function makeFakeSession(backendId: BuiltinBackendId = "claude") {
  const queue: Array<Record<string, unknown>> = [];
  let wake: (() => void) | null = null;
  let closed = false;
  let seq = 1;
  const sessionInstanceId = `si_${Math.random().toString(36).slice(2, 8)}`;
  let resolveClosed!: (value: Record<string, unknown>) => void;
  const closedPromise = new Promise<Record<string, unknown>>((resolve) => {
    resolveClosed = resolve;
  });
  const push = (event: Record<string, unknown>) => {
    queue.push({ sessionInstanceId, sequence: seq++, ...event });
    wake?.();
    wake = null;
  };
  const end = (result: Record<string, unknown> = {
    outcome: "completed",
    requested: true,
    exitCode: 0,
    signal: null,
    cleanup: { status: "released" },
  }) => {
    if (closed) return;
    closed = true;
    resolveClosed(result);
    wake?.();
    wake = null;
  };
  const session = {
    backendId,
    sessionInstanceId,
    events: {
      async *[Symbol.asyncIterator]() {
        while (!closed || queue.length > 0) {
          if (queue.length > 0) {
            yield queue.shift()!;
            continue;
          }
          await new Promise<void>((r) => { wake = r; });
        }
      },
    },
    closed: closedPromise,
    capabilities: { midTurnDelivery: "steer" as const },
    start: vi.fn(async () => ({ status: "accepted" as const })),
    send: vi.fn(async () => ({ status: "accepted" as const })),
    interrupt: vi.fn(async () => ({ status: "accepted" as const })),
    stop: vi.fn(async () => {
      end();
      return { status: "stopped" as const };
    }),
    snapshot: () => ({
      sessionInstanceId,
      state: closed ? "closed" : "running",
      backendSessionId: "bs_1",
      observedModel: null,
      diagnostics: { deliveryPhase: "idle" },
    }),
  };
  return { session, push, end };
}

describe("DailyTokenUsageStore turn-end attribution & midnight day_split", () => {
  it("persists per-day turn end reasons durably across reloads and records day_split only when crossing midnight", async () => {
    const root = mkRoot("alook-turn-end-store-");
    let now = new Date("2026-12-29T00:05:00.000Z");
    const store = new DailyTokenUsageStore(root, () => now, "UTC");

    // Same-day 30s checkpoints must NOT emit day_split.
    await store.recordActiveDuration(
      "bot-1",
      Date.parse("2026-12-28T23:59:00.000Z"),
      Date.parse("2026-12-28T23:59:30.000Z"),
      { backendId: "claude", model: "claude-opus-4-6" },
    );
    let win = await store.usageWindow("bot-1");
    expect(win.turnEnds).toBeUndefined();

    // Interval spanning local midnight MUST emit day_split on both split days.
    await store.recordActiveDuration(
      "bot-1",
      Date.parse("2026-12-28T23:59:30.000Z"),
      Date.parse("2026-12-29T00:00:20.000Z"),
      { backendId: "claude", model: "claude-opus-4-6" },
    );
    await store.recordTurnEndReason("bot-1", "completed_no_usage", Date.parse("2026-12-29T00:00:20.000Z"));
    await store.recordTurnEndReason("bot-1", "completed_no_usage", Date.parse("2026-12-29T00:01:00.000Z"));
    // Turn-end-only bot (no snapshots) is still tracked by trackedBotIds().
    await store.recordTurnEndReason("bot-only-end", "admission_timeout", Date.parse("2026-12-29T00:02:00.000Z"));
    // Pre-retention timestamps are ignored cleanly.
    await store.recordTurnEndReason("bot-1", "errored", Date.parse("2026-01-01T00:00:00.000Z"));

    const reloaded = new DailyTokenUsageStore(root, () => now, "UTC");
    expect(await reloaded.trackedBotIds()).toEqual(expect.arrayContaining(["bot-1", "bot-only-end"]));
    win = await reloaded.usageWindow("bot-1");
    expect(win.turnEnds).toEqual([
      { botId: "bot-1", day: "2026-12-28", reasons: { day_split: 1 } },
      { botId: "bot-1", day: "2026-12-29", reasons: { completed_no_usage: 2, day_split: 1 } },
    ]);

    // Legacy seeding copies only matching bots' turnEnds.
    const childRoot = mkRoot("alook-turn-end-child-");
    const seeded = new DailyTokenUsageStore(childRoot, () => now, "UTC", undefined, {
      legacyDir: root,
      includeLegacyBot: (botId) => botId === "bot-only-end",
    });
    expect((await seeded.usageWindow("bot-only-end")).turnEnds).toEqual([
      { botId: "bot-only-end", day: "2026-12-29", reasons: { admission_timeout: 1 } },
    ]);
    expect((await seeded.usageWindow("bot-1")).turnEnds).toBeUndefined();

    // Retention pruning drops stale turnEnds beyond the 32-day retention window.
    now = new Date("2027-02-10T12:00:00.000Z");
    const pruned = await reloaded.usageWindow("bot-1");
    expect(pruned.turnEnds).toBeUndefined();
  });

  it("rejects invalid turn-end reasons, non-finite timestamps, and corrupt persisted turnEnds", async () => {
    const root = mkRoot("alook-turn-end-bad-");
    const store = new DailyTokenUsageStore(root, () => new Date("2026-12-29T12:00:00.000Z"), "UTC");
    await expect(
      store.recordTurnEndReason("bot-1", "raw_secret" as TurnEndReason),
    ).rejects.toThrow(/invalid turn end reason/);
    await expect(store.recordTurnEndReason("bot-1", "completed", Number.NaN)).rejects.toThrow(/finite/);

    const corruptCases = [
      JSON.stringify({ version: 1, bots: {}, turnEnds: [] }),
      JSON.stringify({ version: 1, bots: {}, turnEnds: { "bot-1": "bad" } }),
      JSON.stringify({
        version: 1,
        bots: {},
        turnEnds: {
          "bot-1": [{ botId: "other", day: "2026-12-29", reasons: { completed: 1 } }],
        },
      }),
    ];
    for (const payload of corruptCases) {
      const dir = mkRoot("alook-turn-end-corrupt-");
      mkdirSync(join(dir, ".telemetry"), { recursive: true });
      writeFileSync(join(dir, ".telemetry", "daily-token-usage.json"), payload, "utf8");
      const badStore = new DailyTokenUsageStore(dir, () => new Date("2026-12-29T12:00:00.000Z"), "UTC");
      await expect(badStore.usageWindow("bot-1")).rejects.toThrow(/invalid daily turn end summaries/);
    }
  });
});

describe("daemon-telemetry D3 same-day token preservation on unavailable status", () => {
  it("preserves earlier same-day non-null agy tokens when a later turn reports token_usage_status=unavailable", async () => {
    const root = mkRoot("alook-telemetry-d3-");
    const sent: HostAgentActivity[] = [];
    const telemetry = createDaemonTelemetry({
      opts: {
        providerQuotaReader: async () => null,
        runtimeReport: [],
      },
      workingDirectoryBase: root,
      log: createLogger({ header: "test-d3" }),
      isStopping: () => false,
      getManager: () => ({
        agentActivity: () => "idle",
        agentBackendId: () => "agy",
        agentCurrentModel: () => "gemini-3-pro",
        modelReportFor: () => undefined,
        liveAgentActivities: () => [{ agentId: "bot-agy", state: "idle" as const }],
      } as never),
      getChannel: () => ({
        status: "open",
        reportAgentActivity: async (payload: HostAgentActivity) => {
          sent.push(payload);
        },
      } as never),
      getRouter: () => null,
    });

    telemetry.recordTokenUsage({
      agentId: "bot-agy",
      backendId: "agy",
      model: "gemini-3-pro",
      usage: { input: 250, output: 80, cache: 10 },
    });
    await vi.waitFor(() => expect(sent.some((f) => f.dailyUsage?.some((s) => s.metrics.input === 250))).toBe(true));

    telemetry.setTokenUsageAvailability({ agentId: "bot-agy", backendId: "agy", status: "unavailable" });
    telemetry.recordTurnEndReason("bot-agy", "usage_unavailable");

    await vi.waitFor(() => {
      const last = sent.at(-1);
      expect(last?.dailyTurnEnds).toEqual([
        expect.objectContaining({
          botId: "bot-agy",
          reasons: { usage_unavailable: 1 },
        }),
      ]);
    });

    const latest = sent.at(-1)!;
    expect(AgentActivityMessageSchema.safeParse({ type: "agent_activity", ...latest }).success).toBe(true);
    const today = latest.dailyUsage?.find((s) => s.day === latest.usageDay);
    expect(today?.metrics).toMatchObject({ input: 250, output: 80, cache: 10 });
    await telemetry.sealAndDrain();
  });

  it("keeps null tokens on unsupported backends (cursor) and when unavailable fires before any tokens exist", async () => {
    const root = mkRoot("alook-telemetry-d3-null-");
    const sent: HostAgentActivity[] = [];
    let backend: BuiltinBackendId = "agy";
    const telemetry = createDaemonTelemetry({
      opts: { providerQuotaReader: async () => null, runtimeReport: [] },
      workingDirectoryBase: root,
      log: createLogger({ header: "test-d3-null" }),
      isStopping: () => false,
      getManager: () => ({
        agentActivity: () => "idle",
        agentBackendId: () => backend,
        agentCurrentModel: () => null,
        modelReportFor: () => undefined,
        liveAgentActivities: () => [{ agentId: "bot-u", state: "idle" as const }],
      } as never),
      getChannel: () => ({
        status: "open",
        reportAgentActivity: async (payload: HostAgentActivity) => { sent.push(payload); },
      } as never),
      getRouter: () => null,
    });

    // Unavailable before any tokens exist -> emits null tokens snapshot + usage_unavailable turn end.
    telemetry.setTokenUsageAvailability({ agentId: "bot-u", backendId: "agy", status: "unavailable" });
    telemetry.recordTurnEndReason("bot-u", "usage_unavailable");
    await vi.waitFor(() => expect(sent.some((f) => f.dailyTurnEnds?.[0]?.reasons.usage_unavailable === 1)).toBe(true));
    const latestAgy = sent.at(-1)!;
    expect(latestAgy.dailyUsage?.[0]?.metrics).toMatchObject({ input: null, output: null, cache: null });

    // Unsupported backend ("cursor") keeps null tokens with activeMs.
    backend = "cursor";
    sent.length = 0;
    await telemetry.dailyTokenUsage.recordActiveDuration(
      "bot-cur",
      Date.now() - 12_000,
      Date.now(),
      { backendId: "cursor" },
    );
    telemetry.recordTurnEndReason("bot-cur", "usage_unavailable");
    await vi.waitFor(() => {
      const matched = sent.some((f) =>
        f.agentId === "bot-cur" && f.dailyTurnEnds?.[0]?.reasons.usage_unavailable === 1,
      );
      expect(matched).toBe(true);
    });
    const latestCur = sent.at(-1)!;
    expect(latestCur.dailyUsage?.[0]?.metrics).toMatchObject({ input: null, output: null, cache: null });
    expect(latestCur.dailyUsage?.[0]?.metrics.activeMs).toBeGreaterThanOrEqual(12_000);
    await telemetry.sealAndDrain();
  });
});

describe("AgentProcessManager turn-end classification & WAE endReason (D2 + D4)", () => {
  it("classifies completed, completed_no_usage, usage_unavailable, errored, interrupted, stall_timeout, admission_timeout, abnormal_exit, and lifecycle_reset", async () => {
    vi.useFakeTimers();
    let clock = 100_000;
    const completedReasons: Array<{ agentId: string; endReason?: TurnEndReason }> = [];
    const endedReasons: Array<{ agentId: string; endReason: TurnEndReason }> = [];
    const opEvents: DaemonOpEvent[] = [];
    const fakes = new Map<string, ReturnType<typeof makeFakeSession>>();

    const manager = new AgentProcessManager({
      driverFor: (agentId) => ({ id: agentId === "bot_cursor" ? "cursor" : agentId === "bot_agy" ? "agy" : "claude" }),
      baseContextFor: (agentId) => ({ agentId, workingDirectory: "/tmp" }),
      sessionFactory: ({ agentId }) => {
        const backend: BuiltinBackendId = agentId === "bot_cursor"
          ? "cursor"
          : agentId === "bot_agy"
            ? "agy"
            : "claude";
        const fake = makeFakeSession(backend);
        if (agentId === "bot_force") {
          fake.session.stop = vi.fn(async () => ({ status: "stopped" as const }));
        }
        fakes.set(agentId, fake);
        return fake.session as never;
      },
      handshakeTimeoutMs: 500,
      staleThresholdMs: 1_000,
      stoppingStuckThresholdMs: 1_000,
      tickIntervalMs: 250,
      now: () => clock,
      onTurnCompleted: ({ agentId, endReason }) => completedReasons.push({ agentId, endReason }),
      onTurnEnded: (info) => endedReasons.push(info),
      onOpTelemetry: (ev) => opEvents.push(ev),
    });
    manager.start();

    const register = (id: string, runtime: BuiltinBackendId) => {
      manager.register(id, {
        runtimeConfig: {
          version: 1,
          runtime,
          model: { kind: "default" },
          mode: { kind: "default" },
        },
      });
    };

    // 1. completed (with token_usage), completed_no_usage, errored, interrupted on claude
    register("bot_1", "claude");
    manager.deliver("bot_1", { id: "m1", text: "turn1" });
    await vi.advanceTimersByTimeAsync(10);
    const f1 = fakes.get("bot_1")!;
    f1.push({ type: "session_started", backendSessionId: "bs_1" });
    f1.push({ type: "turn_started", turnId: "t1", commandIds: ["m1"] });
    f1.push({ type: "token_usage", usage: { input: 10, output: 5, cache: 0 } });
    clock += 100;
    f1.push({ type: "turn_completed", turnId: "t1", commandIds: ["m1"], result: { outcome: "completed" } });
    await vi.advanceTimersByTimeAsync(10);

    // turn 2: completed_no_usage
    f1.push({ type: "turn_started", turnId: "t2", commandIds: ["m2"] });
    clock += 100;
    f1.push({ type: "turn_completed", turnId: "t2", commandIds: ["m2"], result: { outcome: "completed" } });
    await vi.advanceTimersByTimeAsync(10);

    // turn 3: errored (failed outcome without runtime error object)
    f1.push({ type: "turn_started", turnId: "t3", commandIds: ["m3"] });
    clock += 100;
    f1.push({ type: "turn_completed", turnId: "t3", commandIds: ["m3"], result: { outcome: "failed" } });
    await vi.advanceTimersByTimeAsync(10);

    // turn 4: interrupted
    f1.push({ type: "turn_started", turnId: "t4", commandIds: ["m4"] });
    clock += 100;
    f1.push({ type: "turn_completed", turnId: "t4", commandIds: ["m4"], result: { outcome: "interrupted" } });
    await vi.advanceTimersByTimeAsync(10);

    // 2. usage_unavailable on agy (token_usage_status=unavailable) & cursor (unsupported backend)
    register("bot_agy", "agy");
    manager.deliver("bot_agy", { id: "ma1", text: "hi" });
    await vi.advanceTimersByTimeAsync(10);
    const fAgy = fakes.get("bot_agy")!;
    fAgy.push({ type: "session_started", backendSessionId: "bs_agy" });
    fAgy.push({ type: "turn_started", turnId: "ta1", commandIds: ["ma1"] });
    fAgy.push({ type: "token_usage_status", source: "agy.acp", status: "unavailable" });
    fAgy.push({ type: "turn_completed", turnId: "ta1", commandIds: ["ma1"], result: { outcome: "completed" } });
    await vi.advanceTimersByTimeAsync(10);

    register("bot_cursor", "cursor");
    manager.deliver("bot_cursor", { id: "mc1", text: "hi" });
    await vi.advanceTimersByTimeAsync(10);
    const fCur = fakes.get("bot_cursor")!;
    fCur.push({ type: "session_started", backendSessionId: "bs_cur" });
    fCur.push({ type: "turn_started", turnId: "tc1", commandIds: ["mc1"] });
    fCur.push({ type: "turn_completed", turnId: "tc1", commandIds: ["mc1"], result: { outcome: "completed" } });
    await vi.advanceTimersByTimeAsync(10);

    expect(completedReasons).toEqual([
      { agentId: "bot_1", endReason: "completed" },
      { agentId: "bot_1", endReason: "completed_no_usage" },
      { agentId: "bot_1", endReason: "errored" },
      { agentId: "bot_1", endReason: "interrupted" },
      { agentId: "bot_agy", endReason: "usage_unavailable" },
      { agentId: "bot_cursor", endReason: "usage_unavailable" },
    ]);

    // 3. abnormal_exit on mid-turn crash
    register("bot_crash", "claude");
    manager.deliver("bot_crash", { id: "mcr1", text: "hi" });
    await vi.advanceTimersByTimeAsync(10);
    const fCrash = fakes.get("bot_crash")!;
    fCrash.push({ type: "session_started", backendSessionId: "bs_crash" });
    fCrash.push({ type: "turn_started", turnId: "tcr1", commandIds: ["mcr1"] });
    await vi.advanceTimersByTimeAsync(10);
    clock += 200;
    fCrash.end({ outcome: "crashed", exitCode: 1, signal: null });
    await vi.advanceTimersByTimeAsync(10);

    // 4. interrupted on owner_request stopAgent mid-turn
    register("bot_stop", "claude");
    manager.deliver("bot_stop", { id: "ms1", text: "hi" });
    await vi.advanceTimersByTimeAsync(10);
    const fStop = fakes.get("bot_stop")!;
    fStop.push({ type: "session_started", backendSessionId: "bs_stop" });
    fStop.push({ type: "turn_started", turnId: "ts1", commandIds: ["ms1"] });
    await vi.advanceTimersByTimeAsync(10);
    await manager.stop("bot_stop");
    await vi.advanceTimersByTimeAsync(10);

    // 5. admission_timeout on handshake_timeout
    register("bot_hs", "claude");
    manager.deliver("bot_hs", { id: "mhs1", text: "hi" });
    await vi.advanceTimersByTimeAsync(10);
    clock += 600;
    await vi.advanceTimersByTimeAsync(600);

    // 5b. stall_timeout on terminate_stalled
    register("bot_stall", "claude");
    manager.deliver("bot_stall", { id: "mst1", text: "hi" });
    await vi.advanceTimersByTimeAsync(10);
    const fStall = fakes.get("bot_stall")!;
    fStall.push({ type: "session_started", backendSessionId: "bs_stall" });
    fStall.push({ type: "turn_started", turnId: "tst1", commandIds: ["mst1"] });
    await vi.advanceTimersByTimeAsync(10);
    clock += 1_500;
    await vi.advanceTimersByTimeAsync(500);

    // 5c. expire_admission when session accepts idle send without ever starting a turn
    register("bot_admit", "claude");
    manager.deliver("bot_admit", { id: "mad1", text: "hi" });
    await vi.advanceTimersByTimeAsync(10);
    const fAdmit = fakes.get("bot_admit")!;
    fAdmit.push({ type: "session_started", backendSessionId: "bs_admit" });
    fAdmit.push({ type: "turn_started", turnId: "tad1", commandIds: ["mad1"] });
    fAdmit.push({ type: "turn_completed", turnId: "tad1", commandIds: ["mad1"], result: { outcome: "completed" } });
    await vi.advanceTimersByTimeAsync(10);
    manager.deliver("bot_admit", { id: "mad2", text: "never acknowledged" });
    await vi.advanceTimersByTimeAsync(10);
    clock += 1_500;
    await vi.advanceTimersByTimeAsync(500);

    // 5d. force_exit when stopping session never exits after terminate_stalled
    register("bot_force", "claude");
    manager.deliver("bot_force", { id: "mf1", text: "hi" });
    await vi.advanceTimersByTimeAsync(10);
    const fForce = fakes.get("bot_force")!;
    fForce.push({ type: "session_started", backendSessionId: "bs_force" });
    fForce.push({ type: "turn_started", turnId: "tf1", commandIds: ["mf1"] });
    await vi.advanceTimersByTimeAsync(10);
    // Enter stopping via stall timeout while stop() hangs, then exceed stoppingStuckThresholdMs -> force_exit
    clock += 1_500;
    await vi.advanceTimersByTimeAsync(500);
    clock += 1_500;
    await vi.advanceTimersByTimeAsync(500);
    fForce.end();

    // 6. lifecycle_reset on stopAll while a turn is active
    f1.push({ type: "turn_started", turnId: "t5", commandIds: ["m5"] });
    await vi.advanceTimersByTimeAsync(10);
    await manager.stopAll();

    expect(endedReasons).toEqual(expect.arrayContaining([
      { agentId: "bot_crash", endReason: "abnormal_exit" },
      { agentId: "bot_stop", endReason: "interrupted" },
      { agentId: "bot_hs", endReason: "admission_timeout" },
      { agentId: "bot_stall", endReason: "stall_timeout" },
      { agentId: "bot_admit", endReason: "admission_timeout" },
      { agentId: "bot_force", endReason: "abnormal_exit" },
      { agentId: "bot_1", endReason: "lifecycle_reset" },
    ]));
    expect(opEvents.filter((e) => e.name === "daemon.agent_turn").map((e) => e.endReason)).toEqual(
      expect.arrayContaining([
        "completed",
        "completed_no_usage",
        "errored",
        "interrupted",
        "usage_unavailable",
        "abnormal_exit",
        "admission_timeout",
        "stall_timeout",
      ]),
    );
  });
});

describe("Local clones turn-end attribution to parent botId (D2 + D4)", () => {
  it("maps token_usage_status and interrupted outcome in adaptDaemonSessionForClone and emits CloneTurnEndedEvent across all paths", async () => {
    vi.useFakeTimers();
    const fake = makeFakeSession("agy");
    const adapted = adaptDaemonSessionForClone(fake.session as never, { backendId: "agy" });
    const seenEvents: CloneSessionEvent[] = [];
    const unsub = adapted.onEvent((ev) => seenEvents.push(ev));

    fake.push({ type: "token_usage_status", source: "agy.acp", status: "unavailable" });
    fake.push({ type: "turn_completed", turnId: "t1", commandIds: [], result: { outcome: "interrupted" } });
    await vi.advanceTimersByTimeAsync(10);
    expect(seenEvents).toContainEqual({ type: "token_usage_status", backendId: "agy", status: "unavailable" });
    expect(seenEvents).toContainEqual({ type: "turn_completed", interrupted: true });
    unsub();
    fake.end();

    // Exercise handleCloneSessionEvent & teardownCloneEntry across completed, usage_unavailable, completed_no_usage, interrupted, errored, stall_timeout, abnormal_exit, lifecycle_reset.
    const ended: CloneTurnEndedEvent[] = [];
    const host: CloneEventHost = {
      store: {
        issueUnreadBatch: () => ({
          messages: [{
            seq: "#1",
            channel: "/.local/clones",
            sender: "@Main#0001",
            text: "work",
            time: "2026-12-29T00:00:00Z",
          } as never],
          hasMore: false,
          ackBeaconId: null,
          commitDelivery: () => {},
          revertDelivery: () => {},
        }),
        setCloneExternalSessionId: () => {},
      } as never,
      idleTimeoutMs: 60_000,
      stuckTurnTimeoutMs: 5_000,
      sendRetryBaseMs: 100,
      maxConsecutiveSendFailures: 2,
      isClosing: () => false,
      resolveMainHandle: () => "Main#0001",
      setCloneWorking: () => {},
      wakeMainBot: () => {},
      hibernateEntry: async () => {},
      onCloneIdle: () => {},
      fallbackFromStaleResume: () => {},
      terminateCloneWithNotice: async () => {},
      postCloneNoticeAndWake: async () => {},
      onCloneTurnEnded: (ev) => ended.push(ev),
    };

    const makeEntry = (backendId: BuiltinBackendId): ActiveCloneEntry => ({
      agentId: "bot-parent",
      handle: "Clone#1",
      pinned: false,
      voucher: "v1",
      session: { send: async () => ({ delivered: true }), close: async () => {}, onEvent: () => () => {} },
      backendId,
      accountId: null,
      configuredModel: null,
      observedModel: null,
      ephemeralWorkDir: "/tmp",
      resumedFromSessionId: null,
      sessionEstablished: true,
      unsubscribe: () => {},
      busy: false,
      sessionActivity: null,
      steeringInFlight: false,
      steerReturnedWhileInFlight: false,
      inFlightReturnedSteerIds: new Set(),
      committedSteerReverts: [],
      workingReported: false,
      workingSince: null,
      turnStartedForCurrentSend: false,
      dirty: false,
      stopping: false,
      flushGen: 0,
      consecutiveSendFailures: 0,
      retryTimer: null,
      idleTimer: null,
      stuckTurnTimer: null,
      pendingCommit: null,
    });

    const entry = makeEntry("agy");
    await flushCloneEntry(host, entry);
    handleCloneSessionEvent(host, entry, { type: "token_usage", usage: { input: 5, output: 2, cache: 0 } });
    handleCloneSessionEvent(host, entry, { type: "turn_completed" });

    await flushCloneEntry(host, entry);
    handleCloneSessionEvent(host, entry, { type: "token_usage_status", status: "unavailable" });
    handleCloneSessionEvent(host, entry, { type: "turn_completed" });

    await flushCloneEntry(host, entry);
    handleCloneSessionEvent(host, entry, { type: "turn_completed" });

    await flushCloneEntry(host, entry);
    handleCloneSessionEvent(host, entry, { type: "turn_completed", interrupted: true });

    await flushCloneEntry(host, entry);
    handleCloneSessionEvent(host, entry, { type: "turn_started" });
    handleCloneSessionEvent(host, entry, { type: "turn_failed", reason: "boom" });

    // Stuck-turn timeout -> stall_timeout
    await flushCloneEntry(host, entry);
    vi.advanceTimersByTime(5_100);

    // Unexpected session_closed while busy -> abnormal_exit
    const crashEntry = makeEntry("claude");
    await flushCloneEntry(host, crashEntry);
    handleCloneSessionEvent(host, crashEntry, { type: "session_closed", reason: "crashed" });

    // Teardown while busy -> lifecycle_reset
    const teardownEntry = makeEntry("claude");
    await flushCloneEntry(host, teardownEntry);
    const lifecycleHost: CloneLifecycleHost = {
      store: { setCloneStatus: () => {}, getClone: () => null } as never,
      broker: { revoke: () => {} } as never,
      workspaceRootDir: "/tmp",
      entries: new Map(),
      inFlightStarts: new Map(),
      inFlightHibernations: new Map(),
      inFlightStops: new Map(),
      gcTimers: new Map(),
      clearEpochs: new Map(),
      inactivityDeleteMs: 60_000,
      maxLifetimeMs: 60_000,
      eventHost: host,
      isClosing: () => false,
      entryKey: (a, h) => `${a}::${h}`,
      resolveMainAgent: () => null,
      openSession: async () => teardownEntry.session,
      clearGcTimer: () => {},
      wakeMainBot: () => {},
      postCloneNoticeAndWake: async () => {},
      wakeClone: async () => {},
      recoverClone: async () => ({} as never),
      deleteClone: async () => ({} as never),
      hardDeleteClone: async () => ({} as never),
      drainPendingOwnerDmDeletes: async () => {},
    };
    await teardownCloneEntry(lifecycleHost, teardownEntry, { mode: "hibernate" });

    expect(ended.map((e) => e.endReason)).toEqual([
      "completed",
      "usage_unavailable",
      "completed_no_usage",
      "interrupted",
      "errored",
      "stall_timeout",
      "abnormal_exit",
      "lifecycle_reset",
    ]);
    expect(ended.every((e) => e.agentId === "bot-parent")).toBe(true);
  });
});

describe("OpTelemetryBuffer endReason forwarding", () => {
  it("forwards closed-enum endReason on daemon.agent_turn events and ignores invalid values", () => {
    const buf = new OpTelemetryBuffer();
    buf.record({
      kind: "operation",
      name: "daemon.agent_turn",
      surface: "agy",
      target: "bot_turn",
      outcome: "ok",
      durationMs: 420,
      endReason: "completed_no_usage",
    });
    buf.record({
      kind: "operation",
      name: "daemon.agent_turn",
      surface: "agy",
      target: "bot_turn",
      outcome: "ok",
      endReason: "not_a_real_reason" as TurnEndReason,
    });
    const drained = buf.drain();
    expect(drained[0]).toMatchObject({
      name: "daemon.agent_turn",
      endReason: "completed_no_usage",
    });
    expect("endReason" in drained[1]!).toBe(false);
  });
});
