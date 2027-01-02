import { describe, expect, it } from "vitest";
import type { HostCommand } from "@alook/shared";
import { WakeCoordinator } from "./wake-coordinator.js";

type WakeCommand = Extract<HostCommand, { type: "agent:wake" }>;

const wake = (agentId: string, channel: string, latestSeq: number, launchId = `l-${latestSeq}`): WakeCommand => ({
  type: "agent:wake",
  agentId,
  launchId,
  config: { runtime: "codex" } as WakeCommand["config"],
  unreadNotice: { kind: "unread_notice", channel, latestSeq },
});

const ambientWake = (
  agentId: string,
  channel: string,
  latestSeq: number,
  launchId = `l-${latestSeq}`,
): WakeCommand => ({
  ...wake(agentId, channel, latestSeq, launchId),
  unreadNotice: { kind: "unread_notice", channel, latestSeq, direct: false },
});

const tick = () => new Promise<void>((r) => setImmediate(r));

describe("WakeCoordinator (0-Map 1-bit UnreadDoorbell + monotonic sessionEpoch)", () => {
  it("coalesces bursts behind inFlight into dirty and flushes once on recordAccepted with fresh launchId", async () => {
    const coord = new WakeCoordinator();
    const dispatched: WakeCommand[] = [];
    const dispatch = async (cmd: WakeCommand) => { dispatched.push(cmd); };

    expect(await coord.run(wake("a1", "/s/c", 10, "l10"), dispatch)).toEqual({ state: "accepted" });
    expect(dispatched).toHaveLength(1);

    // Exact paired local+WS duplicate notice is suppressed without dirtying.
    expect(await coord.run(wake("a1", "/s/c", 10, "l10_ws"), dispatch)).toEqual({ state: "suppressed", coveredSeq: 10 });
    // Newer wakes behind inFlight coalesce into a single dirty flag.
    expect(await coord.run(wake("a1", "/s/c", 11, "l11"), dispatch)).toEqual({ state: "suppressed", coveredSeq: 11 });
    expect(await coord.run(wake("a1", "/s/c", 12, "l12"), dispatch)).toEqual({ state: "suppressed", coveredSeq: 12 });
    expect(dispatched).toHaveLength(1);

    // Accepting l10 flushes the coalesced burst once with a fresh launchId.
    const epoch = coord.modelSeenGeneration("a1");
    expect(coord.recordAccepted("a1", epoch, { launchId: "l10" })).toBe(true);
    await tick();
    expect(dispatched).toHaveLength(2);
    expect(dispatched[1]!.unreadNotice.latestSeq).toBe(12);
    expect(dispatched[1]!.launchId).not.toBe("l12");
  });

  it("clears dirty without extra flush when JIT pull captured current dirtyVersion before recordAccepted/recordSkipped", async () => {
    const coord = new WakeCoordinator();
    const dispatched: WakeCommand[] = [];
    const dispatch = async (cmd: WakeCommand) => { dispatched.push(cmd); };

    await coord.run(wake("a1", "/s/c", 1, "l1"), dispatch);
    await coord.run(wake("a1", "/s/c", 2, "l2"), dispatch);
    const pullToken = coord.beginInboxPull("a1");
    // JIT pull ran AFTER l2 arrived -> accepting with pullToken.dirtyVersion clears dirty (zero extra pull).
    coord.recordAccepted("a1", pullToken.epoch, { launchId: "l1", dirtyVersion: pullToken.dirtyVersion });
    await tick();
    expect(dispatched).toHaveLength(1);

    // If a new wake arrives AFTER pullToken was captured, dirtyVersion diverges and flush runs!
    await coord.run(wake("a1", "/s/c", 3, "l3"), dispatch);
    const pullToken2 = coord.beginInboxPull("a1");
    await coord.run(wake("a1", "/s/c", 4, "l4"), dispatch);
    coord.recordSkipped("a1", pullToken2.epoch, "l3", pullToken2.dirtyVersion);
    await tick();
    expect(dispatched).toHaveLength(3);
  });

  it("holds waitingForPull on truncated/fallback until drained recordPullSettled or idle, and ignores multi-page hasMore", async () => {
    const coord = new WakeCoordinator();
    const dispatched: WakeCommand[] = [];
    const dispatch = async (cmd: WakeCommand) => { dispatched.push(cmd); };

    coord.recordAgentActivity("a1", "running");
    await coord.run(wake("a1", "/s/c", 25, "l25"), dispatch);
    const epoch = coord.modelSeenGeneration("a1");
    coord.recordAccepted("a1", epoch, { truncated: true, launchId: "l25" });

    // Duplicate wake of same notice does not dirty; non-immediate wake sets dirty while held by waitingForPull.
    expect(await coord.run(wake("a1", "/s/c", 25, "l25_dup"), dispatch)).toEqual({ state: "suppressed", coveredSeq: 25 });
    expect(await coord.run(ambientWake("a1", "/s/c", 26, "l26"), dispatch)).toEqual({
      state: "suppressed",
      coveredSeq: 26,
    });
    expect(dispatched).toHaveLength(1);

    // Multi-page pull (hasMore: true) keeps waitingForPull (zero steer storm).
    const pull1 = coord.beginInboxPull("a1");
    coord.recordPullSettled("a1", pull1, { hasMore: true, drained: true });
    await tick();
    expect(dispatched).toHaveLength(1);

    // Final drained pull at same dirtyVersion clears waitingForPull AND dirty (zero redundant pull).
    coord.recordPullSettled("a1", pull1, { hasMore: false, drained: true });
    await tick();
    expect(dispatched).toHaveLength(1);

    // If a non-immediate wake arrives DURING an in-flight inbox pull, dirtyVersion advances so recordPullSettled flushes it!
    await coord.run(wake("a1", "/s/c", 27, "l27"), dispatch);
    coord.recordAccepted("a1", epoch, { fallback: true, launchId: "l27" });
    const pull2 = coord.beginInboxPull("a1");
    await coord.run(ambientWake("a1", "/s/c", 28, "l28"), dispatch);
    coord.recordPullSettled("a1", pull2, { hasMore: false, drained: true });
    await tick();
    expect(dispatched).toHaveLength(3);
  });

  it("retryable recordReturned waits for idle when active, ignores undrained pulls, and flushes once on idle", async () => {
    const coord = new WakeCoordinator();
    const dispatched: WakeCommand[] = [];
    const dispatch = async (cmd: WakeCommand) => { dispatched.push(cmd); };

    coord.recordAgentActivity("a1", "running");
    await coord.run(wake("a1", "/s/c", 5, "l5"), dispatch);
    const epoch = coord.modelSeenGeneration("a1");
    coord.recordAccepted("a1", epoch, { launchId: "l5" });

    coord.recordReturned("a1", epoch, { retryable: true, launchId: "l5" });
    await tick();
    expect(dispatched).toHaveLength(1); // active === true -> waits for idle

    // Undrained peek pull (ackPulled: false) must NOT clear dirty!
    const peek = coord.beginInboxPull("a1");
    coord.recordPullSettled("a1", peek, { hasMore: false, drained: false });
    await tick();
    expect(dispatched).toHaveLength(1);

    coord.recordAgentActivity("a1", "idle");
    await tick();
    expect(dispatched).toHaveLength(2);
    expect(dispatched[1]!.launchId).not.toBe("l5");
  });

  it("monotonic sessionEpoch drops stale callbacks and preserves pending/inFlight/unacked work only when preservePending=true", async () => {
    const coord = new WakeCoordinator();
    const dispatched: WakeCommand[] = [];
    const dispatch = async (cmd: WakeCommand) => { dispatched.push(cmd); };

    coord.recordAgentActivity("a1", "running");
    await coord.run(wake("a1", "/s/c", 10, "l10"), dispatch);
    const e0 = coord.modelSeenGeneration("a1");
    const pull0 = coord.beginInboxPull("a1");
    coord.recordAccepted("a1", e0, { launchId: "l10" });

    // Mid-turn boundary with unacked active-turn beacon (preservePending=true, hasUnackedWork=true):
    coord.invalidate("a1", true, true);
    expect(coord.modelSeenGeneration("a1")).toBe(e0 + 1);
    expect(coord.recordAccepted("a1", e0, { launchId: "l10" })).toBe(false);
    expect(coord.recordReturned("a1", e0, { retryable: true, launchId: "l10" })).toBe(false);
    expect(coord.recordPullSettled("a1", pull0, { hasMore: false, drained: true })).toBe(false);
    expect(dispatched).toHaveLength(1);

    coord.recordAgentActivity("a1", "idle");
    await tick();
    expect(dispatched).toHaveLength(2);

    // Boundary with preservePending=true and NO pending/inFlight/unacked work does NOT re-wake!
    const e1 = coord.modelSeenGeneration("a1");
    coord.recordAccepted("a1", e1, { launchId: dispatched[1]!.launchId });
    coord.invalidate("a1", true, false);
    coord.recordAgentActivity("a1", "idle");
    await tick();
    expect(dispatched).toHaveLength(2);

    // Hard stop boundary (preservePending=false) drops dirty and never re-wakes on idle.
    await coord.run(wake("a1", "/s/c", 12, "l12"), dispatch);
    coord.invalidate("a1", false, true);
    coord.recordAgentActivity("a1", "idle");
    await tick();
    expect(dispatched).toHaveLength(3);
  });

  it("guards waitingForPullLaunchId and releaseInFlight against mismatched launchIds and flushes dirty on idle delivery error", async () => {
    const coord = new WakeCoordinator();
    const dispatched: WakeCommand[] = [];
    const dispatch = async (cmd: WakeCommand) => { dispatched.push(cmd); };

    // Idle delivery error flushes coalesced dirty wake automatically.
    await coord.run(wake("a1", "/s/c", 1, "l1"), dispatch);
    await coord.run(wake("a1", "/s/c", 2, "l2"), dispatch);
    coord.recordDeliveryAck("a1", "unrelated", "error");
    await tick();
    expect(dispatched).toHaveLength(1);
    coord.recordDeliveryAck("a1", "l1", "error");
    await tick();
    expect(dispatched).toHaveLength(2);

    // Stale fallback recordAccepted / recordReturned for l1 never clobbers l2's waitingForPullLaunchId!
    coord.recordAgentActivity("a1", "running");
    const epoch = coord.modelSeenGeneration("a1");
    const l2Id = dispatched[1]!.launchId;
    coord.recordAccepted("a1", epoch, { truncated: true, launchId: l2Id });
    coord.recordAccepted("a1", epoch, { fallback: true, launchId: "l1" });
    coord.recordReturned("a1", epoch, { retryable: false, launchId: "l1" });
    expect(await coord.run(ambientWake("a1", "/s/c", 3, "l3"), dispatch)).toEqual({
      state: "suppressed",
      coveredSeq: 3,
    });

    // Mismatched releaseInFlight after invalidate does NOT flush while still idle/stopping!
    coord.invalidate("a1", true, false);
    coord.releaseInFlight("a1", "l3", true);
    await tick();
    expect(dispatched).toHaveLength(2);

    // Matching releaseInFlight(retryable=true) on idle flushes cleanly!
    coord.recordAgentActivity("a1", "idle");
    await tick();
    expect(dispatched).toHaveLength(3);
  });

  it("deduplicates local+WS wake twins behind inFlight, strips sessionId on replay, rejects stale pre-truncation pulls, re-flushes on dispatch throw, and keeps active across invalidate(false)", async () => {
    const coord = new WakeCoordinator();
    const dispatched: WakeCommand[] = [];
    let throwFirst = false;
    const dispatch = async (cmd: WakeCommand) => {
      dispatched.push(cmd);
      if (throwFirst) {
        throwFirst = false;
        throw new Error("dispatch boom");
      }
    };

    // 1. Local + WS wake twins behind inFlight only advance desired ONCE and never bump dirtyVersion twice.
    let desiredCalls = 0;
    const onDesired = () => { desiredCalls += 1; };
    await coord.run({ ...wake("a1", "/s/c", 1, "l1"), sessionId: "sess_old" }, dispatch, onDesired);
    expect(desiredCalls).toBe(1);
    const pullBefore = coord.beginInboxPull("a1");
    await coord.run({ ...wake("a1", "/s/c", 2, "l2_local"), sessionId: "sess_old" }, dispatch, onDesired);
    const pullAfterFirstTwin = coord.beginInboxPull("a1");
    await coord.run({ ...wake("a1", "/s/c", 2, "l2_ws"), sessionId: "sess_old" }, dispatch, onDesired);
    const pullAfterSecondTwin = coord.beginInboxPull("a1");
    expect(desiredCalls).toBe(2);
    expect(pullAfterSecondTwin.dirtyVersion).toBe(pullAfterFirstTwin.dirtyVersion);
    expect(pullAfterFirstTwin.dirtyVersion).toBeGreaterThan(pullBefore.dirtyVersion);

    // 2. Stale pull started BEFORE truncated/fallback wake cannot clear waitingForPullLaunchId; fresh pull CAN.
    coord.recordAgentActivity("a1", "running");
    const epoch = coord.modelSeenGeneration("a1");
    coord.recordAccepted("a1", epoch, { launchId: "l1" });
    await tick();
    expect(dispatched).toHaveLength(2);
    // Doorbell replay MUST strip stale sessionId!
    expect(dispatched[1]!.launchId).toMatch(/^doorbell-/);
    expect(dispatched[1]!.sessionId).toBeUndefined();

    const replayId = dispatched[1]!.launchId;
    coord.recordAccepted("a1", epoch, { truncated: true, launchId: replayId });
    const freshPull = coord.beginInboxPull("a1");
    expect(coord.isPullTokenCurrent("a1", freshPull)).toBe(true);
    await coord.run(ambientWake("a1", "/s/c", 3, "l3"), dispatch);
    // pullBefore had dirtyVersion < replay's inFlightDirtyVersion -> MUST return false and NOT flush l3!
    expect(coord.recordPullSettled("a1", pullBefore, { hasMore: false, drained: true })).toBe(false);
    await tick();
    expect(dispatched).toHaveLength(2);
    // isPullTokenCurrent returns false for stale pull tokens after newer wake / accept!
    expect(coord.isPullTokenCurrent("a1", pullBefore)).toBe(false);
    expect(coord.isPullTokenCurrent("a1", freshPull)).toBe(false);
    // Fresh pull started AFTER replay accepted (before l3 arrived) clears waitingForPull and flushes l3!
    expect(coord.recordPullSettled("a1", freshPull, { hasMore: false, drained: true })).toBe(true);
    await tick();
    expect(dispatched).toHaveLength(3);

    // 3. flush() catch re-flushes if a newer wake arrived during throwing dispatch.
    coord.recordAgentActivity("a1", "idle");
    coord.recordAccepted("a1", coord.modelSeenGeneration("a1"), { launchId: dispatched[2]!.launchId });
    throwFirst = true;
    await coord.run(wake("a1", "/s/c", 4, "l4"), async (cmd) => {
      dispatched.push(cmd);
      if (throwFirst) {
        throwFirst = false;
        void coord.run(wake("a1", "/s/c", 5, "l5"), dispatch);
        throw new Error("transient dispatch error");
      }
    });
    await tick();
    expect(dispatched.length).toBeGreaterThanOrEqual(5);

    // 4. invalidate(agentId, false) does NOT clear `active` while session is still running.
    coord.recordAgentActivity("a1", "running");
    coord.invalidate("a1", false, false);
    await coord.run(wake("a1", "/s/c", 6, "l6"), dispatch);
    const eAfter = coord.modelSeenGeneration("a1");
    const countBeforeReturn = dispatched.length;
    coord.recordReturned("a1", eAfter, { retryable: true, launchId: "l6" });
    await tick();
    // Must wait for idle (active remained true across invalidate(false))!
    expect(dispatched).toHaveLength(countBeforeReturn);
    coord.recordAgentActivity("a1", "idle");
    await tick();
    expect(dispatched).toHaveLength(countBeforeReturn + 1);
    coord.recordAccepted("a1", eAfter, { launchId: dispatched.at(-1)!.launchId });

    // 5. invalidate(agentId, true, hasUnackedWork, dropLaunchId) drops lone failing launch without infinite loop,
    //    while preserving a concurrent W2 in inFlightLaunchId (even when dirty === false)!
    const countBeforeDrop = dispatched.length;
    await coord.run(wake("a1", "/s/c", 7, "l7"), dispatch);
    expect(dispatched).toHaveLength(countBeforeDrop + 1);
    coord.invalidate("a1", true, true, "l7"); // lone failing l7 excluded -> dirty stays false!
    coord.recordAgentActivity("a1", "idle");
    await tick();
    expect(dispatched).toHaveLength(countBeforeDrop + 1);

    // Concurrent W2 (l9) entered inFlight while dirty === false (e.g. during async stop of failed l8) -> preserved!
    await coord.run({ ...wake("a1", "/s/c", 9, "l9"), sessionId: "sess_stale" }, dispatch);
    expect(dispatched).toHaveLength(countBeforeDrop + 2);
    coord.invalidate("a1", true, false, "l8_failed"); // l9 !== l8_failed -> preserved!
    coord.recordAgentActivity("a1", "idle");
    await tick();
    expect(dispatched).toHaveLength(countBeforeDrop + 3);
    expect(dispatched.at(-1)!.launchId).toMatch(/^doorbell-/);
    expect(dispatched.at(-1)!.sessionId).toBeUndefined();

    // 6. recordPullSettled does NOT prematurely flush a recordReturned(retryable) wake while active && !waitingForPull;
    //    clearWaitingForPull unblocks back-to-back Turn 2 steers on clean turn completion!
    coord.recordAgentActivity("a1", "running");
    const eNow = coord.modelSeenGeneration("a1");
    const curId = dispatched.at(-1)!.launchId;
    coord.recordAccepted("a1", eNow, { launchId: curId });
    const countBeforeRet = dispatched.length;
    const unrelatedPull = coord.beginInboxPull("a1");
    coord.recordReturned("a1", eNow, { retryable: true, launchId: curId });
    coord.recordPullSettled("a1", unrelatedPull, { hasMore: false, drained: true });
    await tick();
    expect(dispatched).toHaveLength(countBeforeRet); // still active & !wasWaitingForPull -> stays deferred!
    coord.recordAgentActivity("a1", "idle");
    await tick();
    expect(dispatched).toHaveLength(countBeforeRet + 1);

    coord.recordAgentActivity("a1", "running");
    const eTurn = coord.modelSeenGeneration("a1");
    coord.recordAccepted("a1", eTurn, { truncated: true, launchId: dispatched.at(-1)!.launchId });
    await coord.run(ambientWake("a1", "/s/c", 11, "l11"), dispatch);
    expect(dispatched).toHaveLength(countBeforeRet + 1);
    coord.clearWaitingForPull("a1");
    await tick();
    expect(dispatched).toHaveLength(countBeforeRet + 2);

    // 7. Mismatched launchId on recordAccepted returns false and MUST NOT bump acceptVersion or clobber waitingForPull!
    const pullBeforeStale = coord.beginInboxPull("a1");
    expect(coord.recordAccepted("a1", coord.modelSeenGeneration("a1"), { launchId: "stale_old_launch", fallback: true })).toBe(false);
    expect(coord.isPullTokenCurrent("a1", pullBeforeStale)).toBe(true);
  });

  it("releaseInFlight flushes non-retryable dirty wakes while active, but defers retryable until idle", async () => {
    const coord = new WakeCoordinator();
    const dispatched: WakeCommand[] = [];
    const dispatch = (cmd: WakeCommand) => { dispatched.push(cmd); };

    coord.recordAgentActivity("a1", "running");
    expect(await coord.run(wake("a1", "/s/c", 1, "l1"), dispatch)).toEqual({ state: "accepted" });
    expect(dispatched.map((w) => w.launchId)).toEqual(["l1"]);

    // Newer wake arrives while l1 is in-flight -> coalesced as dirty.
    expect(await coord.run(wake("a1", "/s/c", 2, "l2"), dispatch)).toEqual({ state: "suppressed", coveredSeq: 2 });
    expect(dispatched).toHaveLength(1);

    // Non-retryable release (e.g. stopped fence) flushes genuinely newer dirty wake immediately while active.
    coord.releaseInFlight("a1", "l1", false);
    await tick();
    expect(dispatched).toHaveLength(2);
    expect(dispatched[1]!.unreadNotice.latestSeq).toBe(2);
    expect(dispatched[1]!.launchId).toMatch(/^doorbell-/);

    // Retryable release while active MUST NOT spin-loop; it stays dirty until the agent returns to idle.
    const replayId = dispatched[1]!.launchId;
    coord.releaseInFlight("a1", replayId, true);
    await tick();
    expect(dispatched).toHaveLength(2);

    // Once active turn completes ("idle"), the dirty wake flushes exactly once.
    coord.recordAgentActivity("a1", "idle");
    await tick();
    expect(dispatched).toHaveLength(3);
    expect(dispatched[2]!.unreadNotice.latestSeq).toBe(2);
  });

  it("preempts inFlightDeferred on urgent wake, closes the 1ms beginInboxPull race, and preserves monotonic urgency", async () => {
    const coord = new WakeCoordinator();
    const dispatched: WakeCommand[] = [];
    const dispatch = (cmd: WakeCommand) => { dispatched.push(cmd); };

    const deferredWake = (seq: number, launchId: string): WakeCommand => ({
      ...wake("a1", "/srv#1/general", seq, launchId),
      unreadNotice: { kind: "unread_notice", channel: "/srv#1/general", latestSeq: seq, direct: false },
    });
    const directWake = (channel: string, seq: number, launchId: string, direct?: boolean): WakeCommand => ({
      ...wake("a1", channel, seq, launchId),
      unreadNotice: { kind: "unread_notice", channel, latestSeq: seq, ...(direct !== undefined ? { direct } : {}) },
    });

    // 1. Deferred wake enters inFlightDeferred; urgent DM/mention preempts immediately!
    coord.recordAgentActivity("a1", "running");
    expect(await coord.run(deferredWake(10, "l-def-10"), dispatch)).toEqual({ state: "accepted" });
    expect(dispatched).toHaveLength(1);

    // Another deferred wake stays suppressed behind inFlightDeferred.
    expect(await coord.run(deferredWake(11, "l-def-11"), dispatch)).toEqual({ state: "suppressed", coveredSeq: 11 });
    expect(dispatched).toHaveLength(1);

    // Urgent @mention preempts inFlightDeferred immediately and dispatches!
    const preemptRes = await coord.run(directWake("/srv#1/general", 12, "l-dir-12", true), dispatch);
    expect(preemptRes).toEqual({ state: "accepted" });
    expect(dispatched).toHaveLength(2);
    expect(dispatched[1]!.unreadNotice.direct).toBe(true);
    expect(dispatched[1]!.unreadNotice.latestSeq).toBe(12);

    // 2. Monotonic urgency: while urgent l-dir-12 is in-flight, another urgent DM sets dirty, then a non-direct wake arrives
    //    -> dirty replay MUST preserve direct:true (never downgrade to direct:false)!
    const dm1Res = await coord.run(directWake("/.dm/alice#0001", 1, "l-dm-1", true), dispatch);
    expect(dm1Res).toEqual({ state: "suppressed", coveredSeq: 1 });
    expect(await coord.run(deferredWake(13, "l-def-13"), dispatch)).toEqual({ state: "suppressed", coveredSeq: 13 });
    const e1 = coord.modelSeenGeneration("a1");
    coord.recordAccepted("a1", e1, { launchId: dispatched[1]!.launchId });
    await tick();
    expect(dispatched).toHaveLength(3);
    expect(dispatched[2]!.unreadNotice.direct).toBe(true);

    // Finish l-dm replay cleanly.
    coord.recordAccepted("a1", coord.modelSeenGeneration("a1"), { launchId: dispatched[2]!.launchId });

    // 3. 1ms race closure: once JIT beginInboxPull starts for the deferred launchId, inFlightDeferred clears so an
    //    immediate wake does NOT double-dispatch while the pull is in flight (it coalesces into dirty and flushes).
    expect(await coord.run(deferredWake(20, "l-def-20"), dispatch)).toEqual({ state: "accepted" });
    expect(dispatched).toHaveLength(4);
    const pull = coord.beginInboxPull("a1", "l-def-20");
    const dm2Res = await coord.run(directWake("/.dm/alice#0001", 2, "l-dm-2", true), dispatch);
    expect(dm2Res).toEqual({ state: "suppressed", coveredSeq: 2 });
    expect(dispatched).toHaveLength(4);
    coord.recordAccepted("a1", pull.epoch, { launchId: "l-def-20", dirtyVersion: pull.dirtyVersion });
    await tick();
    expect(dispatched).toHaveLength(5);
    expect(dispatched[4]!.unreadNotice.channel).toBe("/.dm/alice#0001");
  });

  it("P0-1/P2-1/P2-2: never sets inFlightDeferred while idle or after idle transition, tracks isWakeLaunchActive, and promotes same-seq urgency", async () => {
    const coord = new WakeCoordinator();
    const dispatched: WakeCommand[] = [];
    const dispatch = (cmd: WakeCommand) => { dispatched.push(cmd); };

    const deferredWake = (channel: string, seq: number, launchId: string): WakeCommand => ({
      ...wake("a1", channel, seq, launchId),
      unreadNotice: { kind: "unread_notice", channel, latestSeq: seq, direct: false },
    });
    const directWake = (channel: string, seq: number, launchId: string): WakeCommand => ({
      ...wake("a1", channel, seq, launchId),
      unreadNotice: { kind: "unread_notice", channel, latestSeq: seq, direct: true },
    });

    // 1. P0-1: Idle/cold-spawn deferred L1 MUST NOT set inFlightDeferred -> L2 before beginInboxPull coalesces cleanly,
    //    and recordAccepted(L1, { truncated: true }) still matches L1!
    expect(await coord.run(deferredWake("/srv#1/ch", 1, "l-cold-1"), dispatch)).toEqual({ state: "accepted" });
    expect(coord.isWakeLaunchActive("a1", "l-cold-1")).toBe(true);
    const l2Idle = await coord.run(directWake("/.dm/alice#0001", 1, "l-dm-2"), dispatch);
    expect(l2Idle).toEqual({ state: "suppressed", coveredSeq: 1 });
    expect(dispatched).toHaveLength(1);
    const e0 = coord.modelSeenGeneration("a1");
    expect(coord.recordAccepted("a1", e0, { launchId: "l-cold-1", truncated: true })).toBe(true);
    coord.clearWaitingForPull("a1");
    await tick();
    expect(dispatched).toHaveLength(2);
    expect(dispatched[1]!.unreadNotice.direct).toBe(true);
    coord.recordAccepted("a1", coord.modelSeenGeneration("a1"), { launchId: dispatched[1]!.launchId });

    // 2. P0-1: Busy -> idle clears inFlightDeferred before async beginInboxPull so L2 does not double-dispatch!
    coord.recordAgentActivity("a1", "running");
    expect(await coord.run(deferredWake("/srv#1/ch", 2, "l-busy-def"), dispatch)).toEqual({ state: "accepted" });
    coord.recordAgentActivity("a1", "idle");
    const l2AfterIdle = await coord.run(directWake("/.dm/alice#0001", 2, "l-dm-after-idle"), dispatch);
    expect(l2AfterIdle).toEqual({ state: "suppressed", coveredSeq: 2 });
    expect(dispatched).toHaveLength(3);
    coord.recordAccepted("a1", coord.modelSeenGeneration("a1"), { launchId: "l-busy-def" });
    await tick();
    expect(dispatched).toHaveLength(4);
    coord.recordAccepted("a1", coord.modelSeenGeneration("a1"), { launchId: dispatched[3]!.launchId });

    // 3. P2-1: Preempting busy inFlightDeferred marks old launchId inactive in isWakeLaunchActive.
    coord.recordAgentActivity("a1", "running");
    await coord.run(deferredWake("/srv#1/ch", 3, "l-preempted"), dispatch);
    expect(coord.isWakeLaunchActive("a1", "l-preempted")).toBe(true);
    await coord.run(directWake("/srv#1/ch", 4, "l-preemptor"), dispatch);
    expect(coord.isWakeLaunchActive("a1", "l-preempted")).toBe(false);
    expect(coord.isWakeLaunchActive("a1", "l-preemptor")).toBe(true);

    // 4. P2-2: Same-seq replay/resync with direct:true promotes a pending dirty direct:false notice!
    await coord.run(deferredWake("/srv#1/ch", 5, "l-def-5"), dispatch);
    await coord.run(directWake("/srv#1/ch", 5, "l-dir-5"), dispatch);
    coord.recordAccepted("a1", coord.modelSeenGeneration("a1"), { launchId: "l-preemptor" });
    await tick();
    expect(dispatched.at(-1)!.unreadNotice.latestSeq).toBe(5);
    expect(dispatched.at(-1)!.unreadNotice.direct).toBe(true);

    // 5. R3 P1-1: Warm-idle recordAccepted sets active=true before flushIfReady so flushed W2(direct:false)
    //    sets inFlightDeferred=true and urgent W3(direct:true) preempts immediately; markInFlightDeferred also enables preemption.
    const coord2 = new WakeCoordinator();
    const d2: WakeCommand[] = [];
    const disp2 = (cmd: WakeCommand) => { d2.push(cmd); };
    await coord2.run(directWake("/srv#1/ch", 1, "l-w1"), disp2);
    await coord2.run(deferredWake("/srv#1/ch", 2, "l-w2"), disp2);
    coord2.recordAccepted("a1", coord2.modelSeenGeneration("a1"), { launchId: "l-w1" });
    await tick();
    expect(d2).toHaveLength(2);
    expect(d2[1]!.unreadNotice.direct).toBe(false);
    // W3 preempts W2 immediately because recordAccepted set active=true before flushing W2!
    const w3Res = await coord2.run(directWake("/.dm/alice#0001", 1, "l-w3"), disp2);
    expect(w3Res).toEqual({ state: "accepted" });
    expect(d2).toHaveLength(3);
    expect(d2[2]!.unreadNotice.channel).toBe("/.dm/alice#0001");

    // markInFlightDeferred promotes matching launchId and ignores mismatched launchId.
    coord2.recordAgentActivity("a1", "idle");
    coord2.recordAccepted("a1", coord2.modelSeenGeneration("a1"), { launchId: d2[2]!.launchId });
    coord2.recordAgentActivity("a1", "idle");
    await coord2.run(deferredWake("/srv#1/ch", 3, "l-w4"), disp2);
    coord2.markInFlightDeferred("a1", "wrong-id");
    const w5Res = await coord2.run(directWake("/srv#1/ch", 4, "l-w5-sup"), disp2);
    expect(w5Res).toEqual({ state: "suppressed", coveredSeq: 4 });
    coord2.markInFlightDeferred("a1", "l-w4");
    const w6Res = await coord2.run(directWake("/.dm/alice#0001", 2, "l-w6"), disp2);
    expect(w6Res).toEqual({ state: "accepted" });
  });

  it("preserves inFlightDeferred across mid-turn CLI beginInboxPull and recordPullSettled while matching JIT launchId clears it", async () => {
    const coord = new WakeCoordinator();
    const dispatched: WakeCommand[] = [];
    const dispatch = (cmd: WakeCommand) => { dispatched.push(cmd); };
    const deferredWake = (seq: number, launchId: string): WakeCommand => ({
      ...wake("a1", "/srv#1/infra", seq, launchId),
      unreadNotice: { kind: "unread_notice", channel: "/srv#1/infra", latestSeq: seq, direct: false },
    });
    const directWake = (seq: number, launchId: string): WakeCommand => ({
      ...wake("a1", "/srv#1/infra", seq, launchId),
      unreadNotice: { kind: "unread_notice", channel: "/srv#1/infra", latestSeq: seq, direct: true },
    });

    coord.recordAgentActivity("a1", "running");

    // 1. Mid-turn CLI pull with hasMore:true (remaining unread) must NOT clobber inFlightDeferred.
    expect(await coord.run(deferredWake(10, "l-def-10"), dispatch)).toEqual({ state: "accepted" });
    const cliPullMore = coord.beginInboxPull("a1");
    expect(coord.recordPullSettled("a1", cliPullMore, { hasMore: true, drained: true })).toBe(true);
    expect(await coord.run(directWake(11, "l-dir-11"), dispatch)).toEqual({ state: "accepted" });
    expect(dispatched.map((w) => w.launchId)).toEqual(["l-def-10", "l-dir-11"]);
    coord.recordAccepted("a1", coord.modelSeenGeneration("a1"), { launchId: "l-dir-11" });

    // 2. Mid-turn CLI pull with hasMore:false, drained:true (empty/drained) must NOT clobber inFlightDeferred.
    expect(await coord.run(deferredWake(20, "l-def-20"), dispatch)).toEqual({ state: "accepted" });
    const cliPullDrained = coord.beginInboxPull("a1");
    expect(coord.recordPullSettled("a1", cliPullDrained, { hasMore: false, drained: true })).toBe(true);
    // Mismatched launchId also leaves inFlightDeferred intact.
    coord.beginInboxPull("a1", "stale-launch-id");
    expect(await coord.run(directWake(21, "l-dir-21"), dispatch)).toEqual({ state: "accepted" });
    expect(dispatched.at(-1)!.launchId).toBe("l-dir-21");
    coord.recordAccepted("a1", coord.modelSeenGeneration("a1"), { launchId: "l-dir-21" });

    // 3. Undrained CLI peek (drained:false) must NOT clobber inFlightDeferred.
    expect(await coord.run(deferredWake(30, "l-def-30"), dispatch)).toEqual({ state: "accepted" });
    const cliPeek = coord.beginInboxPull("a1");
    expect(coord.recordPullSettled("a1", cliPeek, { hasMore: false, drained: false })).toBe(true);
    expect(await coord.run(directWake(31, "l-dir-31"), dispatch)).toEqual({ state: "accepted" });
    expect(dispatched.at(-1)!.launchId).toBe("l-dir-31");
    coord.recordAccepted("a1", coord.modelSeenGeneration("a1"), { launchId: "l-dir-31" });

    // 4. Matching JIT beginInboxPull(agentId, launchId) DOES clear inFlightDeferred so concurrent urgent wake coalesces.
    expect(await coord.run(deferredWake(40, "l-def-40"), dispatch)).toEqual({ state: "accepted" });
    const jitPull = coord.beginInboxPull("a1", "l-def-40");
    expect(await coord.run(directWake(41, "l-dir-41"), dispatch)).toEqual({ state: "suppressed", coveredSeq: 41 });
    coord.recordAccepted("a1", jitPull.epoch, { launchId: "l-def-40", dirtyVersion: jitPull.dirtyVersion });
    await tick();
    expect(dispatched.at(-1)!.unreadNotice.latestSeq).toBe(41);
    expect(dispatched.at(-1)!.unreadNotice.direct).toBe(true);
  });

  it("P0-3/P1-2: urgent wake punches through waitingForPull (preserving dirtyVersion fence) and taskAutoUnblocked has full immediate parity", async () => {
    const coord = new WakeCoordinator();
    const dispatched: WakeCommand[] = [];
    const dispatch = (cmd: WakeCommand) => { dispatched.push(cmd); };
    const taskUnblockedWake = (seq: number, launchId: string): WakeCommand => ({
      ...wake("a1", "/srv#1/tasks", seq, launchId),
      unreadNotice: {
        kind: "unread_notice",
        channel: "/srv#1/tasks",
        latestSeq: seq,
        direct: false,
        taskAutoUnblocked: { taskSeq: seq, remainingBlocked: false },
      },
    });
    const directWake = (channel: string, seq: number, launchId: string): WakeCommand => ({
      ...wake("a1", channel, seq, launchId),
      unreadNotice: { kind: "unread_notice", channel, latestSeq: seq, direct: true },
    });

    coord.recordAgentActivity("a1", "running");

    // 1. P0-3: waitingForPull (truncated / fallback) keeps same-notice and non-immediate wakes suppressed,
    //    but a genuinely newer immediate @mention/DM punches through immediately!
    await coord.run(directWake("/srv#1/ch", 10, "l-trunc-10"), dispatch);
    const e1 = coord.modelSeenGeneration("a1");
    coord.recordAccepted("a1", e1, { truncated: true, launchId: "l-trunc-10" });
    const stalePullBeforePunch = coord.beginInboxPull("a1");
    expect(await coord.run(directWake("/srv#1/ch", 10, "l-trunc-10-dup"), dispatch)).toEqual({
      state: "suppressed",
      coveredSeq: 10,
    });
    expect(await coord.run(ambientWake("a1", "/srv#1/ch", 11, "l-amb-11"), dispatch)).toEqual({
      state: "suppressed",
      coveredSeq: 11,
    });
    expect(dispatched).toHaveLength(1);

    // Newer urgent @mention punches through waitingForPullLaunchId immediately.
    expect(await coord.run(directWake("/srv#1/ch", 12, "l-urgent-12"), dispatch)).toEqual({ state: "accepted" });
    expect(dispatched).toHaveLength(2);
    expect(dispatched[1]!.launchId).toBe("l-urgent-12");
    // A newer wake arrives behind l-urgent-12 -> stale pre-punch pull token MUST NOT clear dirty!
    await coord.run(ambientWake("a1", "/srv#1/ch", 13, "l-amb-13"), dispatch);
    expect(coord.isPullTokenCurrent("a1", stalePullBeforePunch)).toBe(false);
    coord.recordPullSettled("a1", stalePullBeforePunch, { hasMore: false, drained: true });
    coord.recordAccepted("a1", e1, { launchId: "l-urgent-12" });
    await tick();
    expect(dispatched).toHaveLength(3);
    expect(dispatched[2]!.unreadNotice.latestSeq).toBe(13);

    // 2. P1-2: taskAutoUnblocked with direct:false preempts inFlightDeferred, does NOT set inFlightDeferred on flush,
    //    and preserves taskAutoUnblocked across subsequent ambient coalescing!
    expect(await coord.run(taskUnblockedWake(20, "l-task-20"), dispatch)).toEqual({ state: "accepted" });
    expect(dispatched).toHaveLength(4);
    expect(dispatched[3]!.launchId).toBe("l-task-20");

    // Because l-task-20 is immediate (not inFlightDeferred), a concurrent direct wake coalesces behind it cleanly.
    expect(await coord.run(taskUnblockedWake(21, "l-task-21"), dispatch)).toEqual({
      state: "suppressed",
      coveredSeq: 21,
    });
    // Subsequent ambient wake must NOT strip taskAutoUnblocked from pending dirty wake!
    expect(await coord.run(ambientWake("a1", "/srv#1/general", 22, "l-amb-22"), dispatch)).toEqual({
      state: "suppressed",
      coveredSeq: 22,
    });
    coord.recordAccepted("a1", coord.modelSeenGeneration("a1"), { launchId: "l-task-20" });
    await tick();
    expect(dispatched).toHaveLength(5);
    // P1-1: channel MUST remain paired with taskAutoUnblocked.taskSeq ("/srv#1/tasks"), never "/srv#1/general"!
    expect(dispatched[4]!.unreadNotice.channel).toBe("/srv#1/tasks");
    expect(dispatched[4]!.unreadNotice.latestSeq).toBe(21);
    expect(dispatched[4]!.unreadNotice.taskAutoUnblocked).toEqual({ taskSeq: 21, remainingBlocked: false });
    coord.recordAccepted("a1", coord.modelSeenGeneration("a1"), { launchId: dispatched[4]!.launchId });

    // Also test taskAutoUnblocked promoting a pending ambient wake with the SAME seq.
    await coord.run(directWake("/srv#1/ch", 30, "l-dir-30"), dispatch);
    await coord.run(ambientWake("a1", "/srv#1/tasks", 31, "l-amb-31"), dispatch);
    await coord.run(taskUnblockedWake(31, "l-task-31"), dispatch);
    coord.recordAccepted("a1", coord.modelSeenGeneration("a1"), { launchId: "l-dir-30" });
    await tick();
    expect(dispatched.at(-1)!.unreadNotice.taskAutoUnblocked).toEqual({ taskSeq: 31, remainingBlocked: false });
    coord.recordAccepted("a1", coord.modelSeenGeneration("a1"), { launchId: dispatched.at(-1)!.launchId });

    // 3. R1 P1-2 Bug A: urgent wake arriving 1ms BEFORE recordAccepted({ truncated | fallback }) during in-flight pull
    //    skips arming waitingForPullLaunchId and flushes immediately!
    await coord.run(directWake("/srv#1/ch", 40, "l-inflight-40"), dispatch);
    const pullTrunc = coord.beginInboxPull("a1", "l-inflight-40");
    await coord.run(directWake("/.dm/gus#1813", 41, "l-dm-41"), dispatch);
    const countBeforeTrunc = dispatched.length;
    coord.recordAccepted("a1", pullTrunc.epoch, {
      truncated: true,
      launchId: "l-inflight-40",
      dirtyVersion: pullTrunc.dirtyVersion,
    });
    await tick();
    expect(dispatched).toHaveLength(countBeforeTrunc + 1);
    expect(dispatched.at(-1)!.unreadNotice.channel).toBe("/.dm/gus#1813");
    coord.recordAccepted("a1", coord.modelSeenGeneration("a1"), { launchId: dispatched.at(-1)!.launchId });

    // Same for fallback:true when urgent wake arrived before recordAccepted({ fallback: true }).
    await coord.run(directWake("/srv#1/ch", 42, "l-fb-42"), dispatch);
    await coord.run(directWake("/.dm/gus#1813", 43, "l-dm-43"), dispatch);
    const countBeforeFb = dispatched.length;
    coord.recordAccepted("a1", coord.modelSeenGeneration("a1"), { fallback: true, launchId: "l-fb-42" });
    await tick();
    expect(dispatched).toHaveLength(countBeforeFb + 1);
    expect(dispatched.at(-1)!.unreadNotice.channel).toBe("/.dm/gus#1813");
    coord.recordAccepted("a1", coord.modelSeenGeneration("a1"), { launchId: dispatched.at(-1)!.launchId });

    // 4. R1 P1-2 Bug B: run() punch-through preserves pending dirty taskAutoUnblocked + its paired channel!
    await coord.run(ambientWake("a1", "/srv#1/ch", 50, "l-def-50"), dispatch);
    await coord.run(directWake("/srv#1/ch", 51, "l-pre-51"), dispatch);
    // Queue taskAutoUnblocked while l-pre-51 is in-flight, then finish l-pre-51 as truncated at same dirtyVersion
    // so dirty stays queued behind waitingForPullLaunchId, OR punch through waitingForPullLaunchId directly:
    const e51 = coord.modelSeenGeneration("a1");
    coord.recordAccepted("a1", e51, { truncated: true, launchId: "l-pre-51" });
    // Queue ambient taskAutoUnblocked behind waitingForPull? taskAutoUnblocked itself is immediate so it punches through;
    // test punch-through with pending dirty taskAutoUnblocked when l-def-52 is deferred & dirty has taskAutoUnblocked:
    await coord.run(directWake("/srv#1/ch", 52, "l-run-52"), dispatch);
    await coord.run(taskUnblockedWake(53, "l-task-53"), dispatch);
    // Simulate l-run-52 marked deferred (e.g. non-direct flush) -> incoming direct wake punches through and preserves taskAutoUnblocked!
    coord.markInFlightDeferred("a1", "l-run-52");
    expect(await coord.run(directWake("/srv#1/general", 54, "l-punch-54"), dispatch)).toEqual({ state: "accepted" });
    expect(dispatched.at(-1)!.launchId).toBe("l-punch-54");
    expect(dispatched.at(-1)!.unreadNotice.channel).toBe("/srv#1/tasks");
    expect(dispatched.at(-1)!.unreadNotice.direct).toBe(true);
    expect(dispatched.at(-1)!.unreadNotice.taskAutoUnblocked).toEqual({ taskSeq: 53, remainingBlocked: false });

    // 5. Round 1.5 D-P1-2: recordReturned({ retryable: false }) while active immediately flushes genuinely newer dirty wake!
    await coord.run(directWake("/.dm/gus#1813", 60, "l-dm-60"), dispatch);
    const countBeforeNonRetryable = dispatched.length;
    coord.recordReturned("a1", coord.modelSeenGeneration("a1"), { retryable: false, launchId: "l-punch-54" });
    await tick();
    expect(dispatched).toHaveLength(countBeforeNonRetryable + 1);
    expect(dispatched.at(-1)!.unreadNotice.channel).toBe("/.dm/gus#1813");
    expect(dispatched.at(-1)!.unreadNotice.latestSeq).toBe(60);

    // 6. R2 P1: urgent DM W2 arriving BEFORE beginInboxPull on a truncated cold/idle wake W1 MUST flush on recordAccepted!
    const coord2 = new WakeCoordinator();
    const dispatched2: WakeCommand[] = [];
    const dispatch2 = async (cmd: WakeCommand) => {
      dispatched2.push(cmd);
    };
    const eInit = coord2.modelSeenGeneration("a1");
    await coord2.run(ambientWake("a1", "/srv#1/general", 100, "l-cold-100"), dispatch2);
    expect(dispatched2).toHaveLength(1);
    // Urgent DM W2 arrives BEFORE beginInboxPull runs for l-cold-100!
    expect(await coord2.run(directWake("/.dm/gus#1813", 101, "l-dm-101"), dispatch2)).toEqual({
      state: "suppressed",
      coveredSeq: 101,
    });
    // Now beginInboxPull captures dirtyVersion AFTER W2 already incremented it -> recordAccepted({ truncated: true, dirtyVersion })!
    const pullTok = coord2.beginInboxPull("a1", "l-cold-100");
    coord2.recordAccepted("a1", eInit, { truncated: true, launchId: "l-cold-100", dirtyVersion: pullTok.dirtyVersion });
    await tick();
    expect(dispatched2).toHaveLength(2);
    expect(dispatched2[1]!.unreadNotice.channel).toBe("/.dm/gus#1813");
    expect(dispatched2[1]!.unreadNotice.latestSeq).toBe(101);

    // 7. R1 P2-3: taskAutoUnblocked sharing exact (channel, seq) with a prior fallback non-direct wake
    //    MUST punch through waitingForPullLaunchId, while an identical duplicate taskAutoUnblocked still dedups!
    const coord3 = new WakeCoordinator();
    const dispatched3: WakeCommand[] = [];
    const dispatch3 = async (cmd: WakeCommand) => {
      dispatched3.push(cmd);
    };
    const e3 = coord3.modelSeenGeneration("a1");
    await coord3.run(ambientWake("a1", "/srv#1/tasks", 7, "l-fb-7"), dispatch3);
    coord3.recordAccepted("a1", e3, { fallback: true, launchId: "l-fb-7" });
    expect(await coord3.run(taskUnblockedWake(7, "l-unblock-7a"), dispatch3)).toEqual({ state: "accepted" });
    expect(dispatched3).toHaveLength(2);
    expect(dispatched3[1]!.unreadNotice.taskAutoUnblocked).toEqual({ taskSeq: 7, remainingBlocked: false });
    // Identical duplicate twin while l-unblock-7a is in-flight is still deduped (does NOT mark dirty):
    expect(await coord3.run(taskUnblockedWake(7, "l-unblock-7b"), dispatch3)).toEqual({
      state: "suppressed",
      coveredSeq: 7,
    });
    coord3.recordAccepted("a1", e3, { launchId: "l-unblock-7a" });
    await tick();
    expect(dispatched3).toHaveLength(2);
  });
});
