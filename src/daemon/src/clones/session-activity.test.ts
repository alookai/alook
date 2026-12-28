import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CredentialBroker } from "../credentials/credential-broker.js";
import type { DaemonAgentSession } from "../manager/index.js";
import { ActiveRuntimeTracker } from "../telemetry/active-runtime-tracker.js";
import {
  LocalCloneRuntime,
  adaptDaemonSessionForClone,
  type CloneActivityChangeEvent,
  type CloneManagedSession,
  type CloneSessionEvent,
} from "./runtime.js";
import { cleanupCloneWorkspace } from "./workspace.js";

const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    cleanupCloneWorkspace(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

class FakeCloneSession implements CloneManagedSession {
  readonly sent: string[] = [];
  closed = false;
  backendId: CloneManagedSession["backendId"] = "agy";
  configuredModel: string | null = "gemini-2.5-pro";
  midTurnDelivery?: CloneManagedSession["midTurnDelivery"];
  closeDelay?: Promise<void>;
  ignoreUnsubscribe = false;
  private listeners = new Set<(e: CloneSessionEvent) => void>();
  private rawListeners = new Set<(e: CloneSessionEvent) => void>();
  sendImpl?: (text: string, steer?: boolean) => Promise<void | { delivered: boolean; commandId?: string }>;

  onEvent(listener: (event: CloneSessionEvent) => void): () => void {
    this.listeners.add(listener);
    this.rawListeners.add(listener);
    return () => {
      if (!this.ignoreUnsubscribe) this.listeners.delete(listener);
    };
  }

  emit(event: CloneSessionEvent): void {
    for (const l of [...this.listeners]) l(event);
  }

  emitStale(event: CloneSessionEvent): void {
    for (const l of [...this.rawListeners]) l(event);
  }

  async send(input: { text: string; steer?: boolean }): Promise<void | { delivered: boolean; commandId?: string }> {
    this.sent.push(input.text);
    if (this.sendImpl) return await this.sendImpl(input.text, input.steer);
  }

  async close(): Promise<void> {
    if (this.closeDelay) await this.closeDelay;
    this.closed = true;
  }
}

function makeFakeDaemonSession() {
  const queue: Array<Record<string, unknown>> = [];
  let notify: (() => void) | null = null;
  let done = false;
  const pushEvent = (event: Record<string, unknown>) => {
    queue.push(event);
    notify?.();
    notify = null;
  };
  const end = () => {
    done = true;
    notify?.();
    notify = null;
  };
  const session = {
    events: {
      async *[Symbol.asyncIterator]() {
        while (!done || queue.length > 0) {
          if (queue.length === 0) {
            await new Promise<void>((resolve) => { notify = resolve; });
            continue;
          }
          yield queue.shift()!;
        }
      },
    },
    start: vi.fn(async () => ({ status: "accepted" })),
    send: vi.fn(async () => ({ status: "accepted" })),
    stop: vi.fn(async () => {
      end();
      return { status: "stopped" };
    }),
  } as unknown as DaemonAgentSession;
  return { session, pushEvent, end };
}

function createHarness(opts: {
  idleTimeoutMs?: number;
  inactivityDeleteMs?: number;
  maxLifetimeMs?: number;
  midTurnDelivery?: CloneManagedSession["midTurnDelivery"];
  openSession?: () => Promise<CloneManagedSession>;
  onCloneActivityChange?: (clone: CloneActivityChangeEvent, working: boolean) => void;
} = {}) {
  const stateDir = makeTmpDir("alook-sa-state-");
  const mainDir = makeTmpDir("alook-sa-main-");
  const broker = new CredentialBroker({
    upstreamBaseUrl: "http://127.0.0.1:9",
    voucherDir: makeTmpDir("alook-sa-vch-"),
  });
  const sessions: FakeCloneSession[] = [];
  const activityEvents: Array<{ cloneKey: string; working: boolean }> = [];
  const runtime = new LocalCloneRuntime({
    stateDir,
    broker,
    idleTimeoutMs: opts.idleTimeoutMs ?? 15 * 60_000,
    inactivityDeleteMs: opts.inactivityDeleteMs ?? 0,
    maxLifetimeMs: opts.maxLifetimeMs ?? 0,
    stuckTurnTimeoutMs: 0,
    sendRetryBaseMs: 50,
    ownerDmHttp: {
      retryDelaysMs: [],
      fetchImpl: async () => new Response(null, { status: 404 }),
    },
    resolveMainAgent: () => ({
      handle: "Maia#6751",
      name: "Maia",
      runnerKey: "rk-main",
      online: true,
      workingDirectory: mainDir,
      backendId: "agy",
      model: "gemini-2.5-pro",
    }),
    openSession: async () => {
      if (opts.openSession) return opts.openSession();
      const s = new FakeCloneSession();
      if (opts.midTurnDelivery) s.midTurnDelivery = opts.midTurnDelivery;
      sessions.push(s);
      return s;
    },
    deliverToMain: () => true,
    onCloneActivityChange: (clone, working) => {
      activityEvents.push({ cloneKey: clone.cloneKey, working });
      opts.onCloneActivityChange?.(clone, working);
    },
  });
  const sendMain = (text: string) => {
    runtime.pullInbox("bot-1", { isMain: true });
    return runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text });
  };
  return { runtime, sessions, activityEvents, sendMain, stateDir };
}

describe("LocalCloneRuntime session_activity tracking", () => {
  it(
    "adaptDaemonSessionForClone forwards session_activity status/source and drops late events after close",
    async () => {
      const { session, pushEvent, end } = makeFakeDaemonSession();
      const adapted = adaptDaemonSessionForClone(session, { backendId: "agy" });
      const seen: CloneSessionEvent[] = [];
      adapted.onEvent((event) => seen.push(event));

      await adapted.send({ text: "hello" });
      pushEvent({ type: "session_activity", observation: { status: "running", source: "agy.native" } });
      pushEvent({ type: "session_activity", observation: { status: "unknown", source: "agy.native" } });
      pushEvent({ type: "session_activity", observation: { status: "idle", source: "agy.native" } });
      pushEvent({ type: "session_closed", result: { outcome: "stopped" } });
      pushEvent({ type: "session_activity", observation: { status: "running", source: "stale.native" } });
      end();

      await vi.waitFor(() => {
        expect(seen.some((e) => e.type === "session_closed")).toBe(true);
      });
      expect(seen).toEqual([
        { type: "session_activity", observation: { status: "running", source: "agy.native" } },
        { type: "session_activity", observation: { status: "unknown", source: "agy.native" } },
        { type: "session_activity", observation: { status: "idle", source: "agy.native" } },
        { type: "session_closed", reason: "stopped" },
      ]);
    },
  );

  it(
    "keeps clone working across turn_completed while session_activity is running until idle",
    async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-28T06:00:00.000Z"));
      let nowMs = Date.now();
      const recordedSegments: Array<{ botId: string; startMs: number; endMs: number }> = [];
      const tracker = new ActiveRuntimeTracker({
        recordSegment: (botId, startMs, endMs) => {
          recordedSegments.push({ botId, startMs, endMs });
        },
        checkpointIntervalMs: 0,
        nowWallMs: () => nowMs,
        nowMonoMs: () => nowMs,
      });
      const syncDailyUsageCalls: string[] = [];

      const { runtime, sessions, activityEvents, sendMain } = createHarness({
        idleTimeoutMs: 15 * 60_000,
        onCloneActivityChange: (clone, working) => {
          void tracker.observeActivity(
            clone.agentId,
            working ? "running" : "idle",
            { backendId: clone.backendId ?? null, model: clone.model ?? null },
            clone.cloneKey,
          );
          if (!working) syncDailyUsageCalls.push(clone.agentId);
        },
      });

      const created = await runtime.createClone("bot-1", "Background agy work");
      const session = sessions[0]!;
      sendMain(`@${created.handle} launch background task`);
      await vi.advanceTimersByTimeAsync(0);
      expect(session.sent).toHaveLength(1);

      session.emit({ type: "turn_started" });
      session.emit({ type: "session_activity", observation: { status: "running", source: "agy.native" } });
      expect(activityEvents).toHaveLength(1);
      expect(activityEvents[0]?.working).toBe(true);

      // Advance 2m during root turn, then root turn completes while session_activity stays "running"
      nowMs += 2 * 60_000;
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      session.emit({ type: "turn_completed" });

      expect(runtime.hasWorkingClones("bot-1")).toBe(true);
      expect(runtime.workingCloneAgentIds()).toEqual(["bot-1"]);
      expect(runtime.listActiveClones("bot-1")[0]?.status).toBe("working");
      expect(runtime.listCloneSnapshots("bot-1")[0]?.status).toBe("working");
      expect(runtime.activeBackendId("bot-1")).toBe("agy");
      expect(runtime.activeModel("bot-1")).toBe("gemini-2.5-pro");
      expect(activityEvents).toHaveLength(1);
      expect(syncDailyUsageCalls).toHaveLength(0);

      // Advance 20m (> 15m idleTimeoutMs): clone MUST NOT hibernate and ActiveRuntimeTracker keeps accruing time
      nowMs += 20 * 60_000;
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(session.closed).toBe(false);
      expect(runtime.hasWorkingClones("bot-1")).toBe(true);

      // Background task finishes -> session_activity transitions to "idle"
      session.emit({ type: "session_activity", observation: { status: "idle", source: "agy.native" } });
      expect(runtime.hasWorkingClones("bot-1")).toBe(false);
      expect(runtime.workingCloneAgentIds()).toEqual([]);
      expect(runtime.listActiveClones("bot-1")[0]?.status).toBe("idle");
      expect(runtime.listCloneSnapshots("bot-1")[0]?.status).toBe("idle");
      expect(activityEvents).toHaveLength(2);
      expect(activityEvents[1]?.working).toBe(false);
      expect(syncDailyUsageCalls).toEqual(["bot-1"]);

      // Full 22m (2m root + 20m post-turn background) was tracked in ActiveRuntimeTracker
      await vi.advanceTimersByTimeAsync(0);
      const totalTrackedMs = recordedSegments.reduce((sum, seg) => sum + (seg.endMs - seg.startMs), 0);
      expect(totalTrackedMs).toBe(22 * 60_000);

      // Duplicate "idle" must not reset the 15m hibernation deadline
      nowMs += 10 * 60_000;
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      session.emit({ type: "session_activity", observation: { status: "idle", source: "agy.native" } });
      expect(session.closed).toBe(false);

      // Remaining 5m completes the 15m idle hibernation window
      nowMs += 5 * 60_000;
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(session.closed).toBe(true);

      await runtime.closeAll();
    },
  );

  it(
    "resumes working on post-turn running, and never blocks hibernation, GC, or rollover on unknown",
    async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-28T07:00:00.000Z"));

      // Case 1: post-turn running cancels idle & GC timers; persistent "unknown" allows hibernation & GC
      const h1 = createHarness({ idleTimeoutMs: 1_000, inactivityDeleteMs: 2_000 });
      const c1 = await h1.runtime.createClone("bot-1", "Reactive wakeup");
      const s1 = h1.sessions[0]!;
      h1.sendMain(`@${c1.handle} arm background work`);
      await vi.advanceTimersByTimeAsync(0);
      s1.emit({ type: "turn_started" });
      s1.emit({ type: "turn_completed" });
      expect(h1.activityEvents.map((e) => e.working)).toEqual([true, false]);

      // Halfway to idle hibernation, reactive wakeup emits session_activity("running")
      await vi.advanceTimersByTimeAsync(600);
      s1.emit({ type: "session_activity", observation: { status: "running", source: "agy.native" } });
      expect(h1.runtime.hasWorkingClones("bot-1")).toBe(true);
      expect(h1.activityEvents.map((e) => e.working)).toEqual([true, false, true]);

      // Exceed both idleTimeoutMs (1s) and inactivityDeleteMs (2s) -> still alive and working
      await vi.advanceTimersByTimeAsync(2_500);
      expect(s1.closed).toBe(false);
      expect(h1.runtime.hasWorkingClones("bot-1")).toBe(true);

      // Transition to persistent "unknown" -> stops working and immediately unblocks GC expiry
      s1.emit({ type: "session_activity", observation: { status: "unknown", source: "agy.native" } });
      expect(h1.runtime.hasWorkingClones("bot-1")).toBe(false);
      expect(h1.activityEvents.map((e) => e.working)).toEqual([true, false, true, false]);
      await vi.advanceTimersByTimeAsync(0);
      expect(s1.closed).toBe(true);
      expect(h1.runtime.listActiveClones("bot-1")).toHaveLength(0);
      await h1.runtime.closeAll();

      // Case 2: persistent "unknown" (no GC expiry) still hibernates after idleTimeoutMs
      const h2 = createHarness({ idleTimeoutMs: 1_000, inactivityDeleteMs: 0 });
      const c2 = await h2.runtime.createClone("bot-1", "Unknown hibernation");
      const s2 = h2.sessions[0]!;
      h2.sendMain(`@${c2.handle} run`);
      await vi.advanceTimersByTimeAsync(0);
      s2.emit({ type: "turn_started" });
      s2.emit({ type: "session_activity", observation: { status: "unknown", source: "agy.native" } });
      s2.emit({ type: "turn_completed" });
      expect(h2.runtime.hasWorkingClones("bot-1")).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(s2.closed).toBe(true);
      await h2.runtime.closeAll();

      // Case 3: persistent "unknown" does NOT block rolloverIdleSessions
      const h3 = createHarness({ idleTimeoutMs: 60_000 });
      const c3 = await h3.runtime.createClone("bot-1", "Unknown rollover");
      const s3 = h3.sessions[0]!;
      h3.sendMain(`@${c3.handle} run`);
      await vi.advanceTimersByTimeAsync(0);
      s3.emit({ type: "turn_started" });
      s3.emit({ type: "session_activity", observation: { status: "unknown", source: "agy.native" } });
      s3.emit({ type: "turn_completed" });
      h3.runtime.rolloverIdleSessions(["agy"]);
      await vi.advanceTimersByTimeAsync(0);
      expect(s3.closed).toBe(true);
      await h3.runtime.closeAll();
    },
  );

  it(
    "handles unread wake and empty wakeClone while busy=false and sessionActivity=running",
    async () => {
      vi.useFakeTimers();
      const { runtime, sessions, activityEvents, sendMain } = createHarness({ idleTimeoutMs: 1_000 });
      const created = await runtime.createClone("bot-1", "Wake while bg running");
      const session = sessions[0]!;

      // Initial turn ends with background session_activity still "running"
      sendMain(`@${created.handle} turn 1`);
      await vi.advanceTimersByTimeAsync(0);
      session.emit({ type: "turn_started" });
      session.emit({ type: "session_activity", observation: { status: "running", source: "agy.native" } });
      session.emit({ type: "turn_completed" });
      expect(runtime.hasWorkingClones("bot-1")).toBe(true);

      // Empty wakeClone while running MUST keep clone working without resetting working=false
      runtime.wakeClone("bot-1", created.handle);
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.hasWorkingClones("bot-1")).toBe(true);
      expect(activityEvents.map((e) => e.working)).toEqual([true]);

      // Real unread sendMain wake while busy=false && sessionActivity="running" dispatches Turn 2
      sendMain(`@${created.handle} turn 2`);
      await vi.advanceTimersByTimeAsync(0);
      expect(session.sent).toHaveLength(2);
      expect(session.sent[1]).toContain("turn 2");

      session.emit({ type: "turn_started" });
      session.emit({ type: "turn_completed" });
      // Still working across Turn 2 completion because sessionActivity is still "running"
      expect(runtime.hasWorkingClones("bot-1")).toBe(true);
      expect(activityEvents.map((e) => e.working)).toEqual([true]);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(session.closed).toBe(false);

      // Once session_activity transitions to "idle", transitions to idle and hibernates after 1s
      session.emit({ type: "session_activity", observation: { status: "idle", source: "agy.native" } });
      expect(runtime.hasWorkingClones("bot-1")).toBe(false);
      expect(activityEvents.map((e) => e.working)).toEqual([true, false]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(session.closed).toBe(true);

      await runtime.closeAll();
    },
  );

  it(
    "preserves sessionActivity on turn_failed and transient send() error until idle or closed",
    async () => {
      vi.useFakeTimers();
      const { runtime, sessions, activityEvents, sendMain } = createHarness({ idleTimeoutMs: 1_000 });
      const created = await runtime.createClone("bot-1", "Error preservation");
      const session = sessions[0]!;

      // 1. Mid-turn turn_failed while session_activity="running" keeps working until "idle"
      sendMain(`@${created.handle} first turn`);
      await vi.advanceTimersByTimeAsync(0);
      session.emit({ type: "turn_started" });
      session.emit({ type: "session_activity", observation: { status: "running", source: "agy.native" } });
      session.emit({ type: "turn_failed", reason: "provider boom" });

      expect(runtime.hasWorkingClones("bot-1")).toBe(true);
      expect(activityEvents.map((e) => e.working)).toEqual([true]);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(session.closed).toBe(false);

      // 2. Transient send() error while session_activity="running" preserves working state
      let failOnce = true;
      session.sendImpl = async () => {
        if (failOnce) {
          failOnce = false;
          throw new Error("transient send failure");
        }
      };
      sendMain(`@${created.handle} second turn`);
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.hasWorkingClones("bot-1")).toBe(true);
      expect(activityEvents.map((e) => e.working)).toEqual([true]);

      // 3. Pre-start turn_failed (before turn_started) on retry also preserves running sessionActivity
      await vi.advanceTimersByTimeAsync(50);
      session.emit({ type: "turn_failed", reason: "command_returned" });
      expect(runtime.hasWorkingClones("bot-1")).toBe(true);
      expect(activityEvents.map((e) => e.working)).toEqual([true]);

      // Retry succeeds and completes; once session_activity transitions to "idle", clone idles cleanly
      await vi.advanceTimersByTimeAsync(100);
      session.emit({ type: "turn_started" });
      session.emit({ type: "turn_completed" });
      expect(runtime.hasWorkingClones("bot-1")).toBe(true);
      session.emit({ type: "session_activity", observation: { status: "idle", source: "agy.native" } });
      expect(runtime.hasWorkingClones("bot-1")).toBe(false);
      expect(activityEvents.map((e) => e.working)).toEqual([true, false]);

      // 4. Mid-turn turn_failed when sessionActivity is "idle" sets working=false immediately
      sendMain(`@${created.handle} third turn`);
      await vi.advanceTimersByTimeAsync(0);
      session.emit({ type: "turn_started" });
      session.emit({ type: "turn_failed", reason: "idle error" });
      expect(runtime.hasWorkingClones("bot-1")).toBe(false);
      expect(activityEvents.map((e) => e.working)).toEqual([true, false, true, false]);

      await runtime.closeAll();
    },
  );

  it(
    "defers rollover while running and settles steer finally + pendingAccountRollover cleanly",
    async () => {
      vi.useFakeTimers();

      // Case A: steer in-flight + rolloverIdleSessions + turn_completed (not running) -> settles idle & rolls over
      const h1 = createHarness({ idleTimeoutMs: 60_000, midTurnDelivery: "steer" });
      const c1 = await h1.runtime.createClone("bot-1", "Steer rollover idle");
      const s1 = h1.sessions[0]!;
      let releaseSteer1!: () => void;
      s1.sendImpl = async (_text, steer) => {
        if (!steer) return;
        await new Promise<void>((r) => { releaseSteer1 = r; });
        return { delivered: true, commandId: "cmd-1" };
      };
      h1.sendMain(`@${c1.handle} root turn`);
      await vi.advanceTimersByTimeAsync(0);
      s1.emit({ type: "turn_started" });

      // Trigger mid-turn steer (now steeringInFlight=true)
      h1.sendMain(`@${c1.handle} steer msg`);
      await vi.advanceTimersByTimeAsync(0);
      // Rollover arrives while steer is in-flight -> sets pendingAccountRollover=true
      h1.runtime.rolloverIdleSessions(["agy"]);
      // Root turn completes while steer is still in-flight (bumps flushGen, so abortIfStale marks dirty=true)
      s1.emit({ type: "turn_completed" });
      expect(s1.closed).toBe(false);

      // Steer finishes -> finally MUST NOT loop into flushCloneEntry; settles working=false & rolls over
      releaseSteer1();
      await vi.advanceTimersByTimeAsync(0);
      expect(s1.closed).toBe(true);
      expect(h1.activityEvents.some((e) => e.working === false)).toBe(true);
      expect(h1.sessions).toHaveLength(2);
      expect(h1.sessions[1]!.sent[0]).toContain("steer msg");
      await h1.runtime.closeAll();

      // Case B: steer in-flight + rollover + turn_completed while session_activity="running" -> defers until idle
      const h2 = createHarness({ idleTimeoutMs: 60_000, midTurnDelivery: "steer" });
      const c2 = await h2.runtime.createClone("bot-1", "Steer rollover running");
      const s2 = h2.sessions[0]!;
      let releaseSteer2!: () => void;
      s2.sendImpl = async (_text, steer) => {
        if (!steer) return;
        await new Promise<void>((r) => { releaseSteer2 = r; });
        return { delivered: true, commandId: "cmd-2" };
      };
      h2.sendMain(`@${c2.handle} root turn 2`);
      await vi.advanceTimersByTimeAsync(0);
      s2.emit({ type: "turn_started" });
      s2.emit({ type: "session_activity", observation: { status: "running", source: "agy.native" } });
      h2.sendMain(`@${c2.handle} steer msg 2`);
      await vi.advanceTimersByTimeAsync(0);
      h2.runtime.rolloverIdleSessions(["agy"]);
      s2.emit({ type: "turn_completed" });
      releaseSteer2();
      await vi.advanceTimersByTimeAsync(0);

      // Still working because session_activity="running"; even an extra wakeClone keeps working & defers rollover
      expect(s2.closed).toBe(false);
      expect(h2.runtime.hasWorkingClones("bot-1")).toBe(true);
      h2.runtime.wakeClone("bot-1", c2.handle);
      await vi.advanceTimersByTimeAsync(0);
      expect(s2.closed).toBe(false);
      expect(h2.runtime.hasWorkingClones("bot-1")).toBe(true);

      // Once session_activity transitions to "idle", deferred rollover hibernates cleanly and rewakes
      s2.emit({ type: "session_activity", observation: { status: "idle", source: "agy.native" } });
      await vi.advanceTimersByTimeAsync(0);
      expect(s2.closed).toBe(true);
      expect(h2.sessions).toHaveLength(2);
      await h2.runtime.closeAll();
    },
  );

  it(
    "clears sessionActivity on delete, hibernate, and session_closed, and ignores stale events",
    async () => {
      vi.useFakeTimers();
      const { runtime, sessions, activityEvents, sendMain } = createHarness({ idleTimeoutMs: 5_000 });

      // Case A: clone delete during post-turn running session_activity + late event during session.close()
      const c1 = await runtime.createClone("bot-1", "Delete while running");
      const s1 = sessions[0]!;
      let releaseClose!: () => void;
      s1.closeDelay = new Promise<void>((r) => { releaseClose = r; });
      s1.ignoreUnsubscribe = true;

      sendMain(`@${c1.handle} start bg`);
      await vi.advanceTimersByTimeAsync(0);
      s1.emit({ type: "turn_started" });
      s1.emit({ type: "session_activity", observation: { status: "running", source: "agy.native" } });
      s1.emit({ type: "turn_completed" });
      expect(runtime.hasWorkingClones("bot-1")).toBe(true);

      const deletePromise = runtime.deleteClone("bot-1", c1.handle);
      expect(runtime.hasWorkingClones("bot-1")).toBe(false);
      expect(activityEvents.at(-1)?.working).toBe(false);
      const countAfterDelete = activityEvents.length;

      s1.emitStale({ type: "session_activity", observation: { status: "running", source: "stale" } });
      expect(runtime.hasWorkingClones("bot-1")).toBe(false);
      expect(activityEvents).toHaveLength(countAfterDelete);

      releaseClose();
      await deletePromise;
      s1.emitStale({ type: "session_activity", observation: { status: "running", source: "stale" } });
      expect(runtime.hasWorkingClones("bot-1")).toBe(false);
      expect(activityEvents).toHaveLength(countAfterDelete);

      // Case B: session_closed during post-turn running session_activity -> clears cleanly, late event ignored
      const c2 = await runtime.createClone("bot-1", "Crash while running");
      const s2 = sessions[1]!;
      s2.ignoreUnsubscribe = true;
      sendMain(`@${c2.handle} start bg 2`);
      await vi.advanceTimersByTimeAsync(0);
      s2.emit({ type: "turn_started" });
      s2.emit({ type: "session_activity", observation: { status: "running", source: "agy.native" } });
      s2.emit({ type: "turn_completed" });
      expect(runtime.hasWorkingClones("bot-1")).toBe(true);

      s2.emit({ type: "session_closed", reason: "sigkill" });
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.hasWorkingClones("bot-1")).toBe(false);
      expect(activityEvents.at(-1)?.working).toBe(false);
      const countAfterCrash = activityEvents.length;

      s2.emitStale({ type: "session_activity", observation: { status: "running", source: "stale" } });
      expect(runtime.hasWorkingClones("bot-1")).toBe(false);
      expect(activityEvents).toHaveLength(countAfterCrash);

      // Case C: hibernate + resume into fresh session; stale event from old session cannot affect new session
      const c3 = await runtime.createClone("bot-1", "Hibernate and resume");
      const s3Old = sessions[2]!;
      s3Old.ignoreUnsubscribe = true;
      sendMain(`@${c3.handle} first`);
      await vi.advanceTimersByTimeAsync(0);
      s3Old.emit({ type: "turn_started" });
      s3Old.emit({ type: "session_activity", observation: { status: "running", source: "agy.native" } });
      s3Old.emit({ type: "turn_completed" });

      await runtime.hibernateAgentClones("bot-1");
      expect(runtime.hasWorkingClones("bot-1")).toBe(false);
      expect(s3Old.closed).toBe(true);

      sendMain(`@${c3.handle} second`);
      await vi.advanceTimersByTimeAsync(0);
      const s3New = sessions[3]!;
      s3New.emit({ type: "turn_started" });
      s3New.emit({ type: "turn_completed" });
      expect(runtime.hasWorkingClones("bot-1")).toBe(false);
      const countBeforeOldEvent = activityEvents.length;

      s3Old.emitStale({ type: "session_activity", observation: { status: "running", source: "stale-old" } });
      expect(runtime.hasWorkingClones("bot-1")).toBe(false);
      expect(activityEvents).toHaveLength(countBeforeOldEvent);

      await runtime.closeAll();
    },
  );
});
