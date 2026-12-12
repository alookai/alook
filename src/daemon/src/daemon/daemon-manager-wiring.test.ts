import { describe, expect, it, vi } from "vitest";
import { createEffectiveActivitySync } from "./daemon-manager-wiring.js";

function makeSyncHarness(options?: {
  hasWorkingClones?: boolean;
  hasLiveSession?: boolean;
}) {
  let hasWorkingClones = options?.hasWorkingClones ?? false;
  let hasLiveSession = options?.hasLiveSession ?? true;
  const observeActivity = vi.fn();
  const reportAgentActivity = vi.fn();
  const refreshMachineQuota = vi.fn();
  const startActivityReassert = vi.fn();
  const stopActivityReassert = vi.fn();
  const markLocallyStarted = vi.fn();
  const markLocallyStopped = vi.fn();
  const followObserve = vi.fn();

  const sync = createEffectiveActivitySync({
    isStopping: () => false,
    telemetry: {
      activeRuntimeTracker: { observeActivity },
      reportAgentActivity,
      refreshMachineQuota,
      startActivityReassert,
      stopActivityReassert,
    } as never,
    getManager: () => ({
      agentActivity: () => "idle",
      agentBackendId: () => "codex-cli",
      agentCurrentModel: () => "gpt-5",
      hasLiveSession: () => hasLiveSession,
    } as never),
    getRouter: () => ({
      markLocallyStarted,
      markLocallyStopped,
    } as never),
    getFollowWatchdog: () => ({
      observeAgentActivity: followObserve,
    } as never),
    getLocalClones: () => ({
      hasWorkingClones: () => hasWorkingClones,
      activeBackendId: () => null,
      activeModel: () => null,
    } as never),
  });

  return {
    sync,
    setHasWorkingClones: (value: boolean) => { hasWorkingClones = value; },
    setHasLiveSession: (value: boolean) => { hasLiveSession = value; },
    observeActivity,
    reportAgentActivity,
    refreshMachineQuota,
    startActivityReassert,
    stopActivityReassert,
    markLocallyStarted,
    markLocallyStopped,
    followObserve,
  };
}

describe("createEffectiveActivitySync", () => {
  it("stops activity reassert and does not mark locally started when parent transitions to stopping with 0 working clones", () => {
    const h = makeSyncHarness({ hasWorkingClones: false });

    h.sync("bot-1", "parent", "stopping");

    expect(h.reportAgentActivity).toHaveBeenCalledWith({ agentId: "bot-1", state: "stopping" });
    expect(h.stopActivityReassert).toHaveBeenCalledExactlyOnceWith("bot-1");
    expect(h.startActivityReassert).not.toHaveBeenCalled();
    expect(h.markLocallyStarted).not.toHaveBeenCalled();
    expect(h.refreshMachineQuota).not.toHaveBeenCalled();
    expect(h.followObserve).toHaveBeenCalledWith("bot-1", true);
  });

  it("stops reasserting when transitioning running -> stopping -> idle with 0 working clones", () => {
    const h = makeSyncHarness({ hasWorkingClones: false, hasLiveSession: false });

    h.sync("bot-1", "parent", "running");
    expect(h.markLocallyStarted).toHaveBeenCalledTimes(1);
    expect(h.startActivityReassert).toHaveBeenCalledTimes(1);

    h.sync("bot-1", "parent", "stopping");
    expect(h.markLocallyStarted).toHaveBeenCalledTimes(1);
    expect(h.startActivityReassert).toHaveBeenCalledTimes(1);
    expect(h.stopActivityReassert).toHaveBeenCalledTimes(1);

    h.sync("bot-1", "parent", "idle");
    expect(h.stopActivityReassert).toHaveBeenCalledTimes(2);
    expect(h.refreshMachineQuota).toHaveBeenCalledWith("codex-cli");
    expect(h.markLocallyStopped).toHaveBeenCalledWith("bot-1");
  });

  it("keeps effective state running and reasserting when parent is stopping while a clone is still working", () => {
    const h = makeSyncHarness({ hasWorkingClones: true });

    h.sync("bot-1", "parent", "stopping");

    expect(h.reportAgentActivity).toHaveBeenCalledWith({ agentId: "bot-1", state: "running" });
    expect(h.markLocallyStarted).toHaveBeenCalledExactlyOnceWith("bot-1");
    expect(h.startActivityReassert).toHaveBeenCalledExactlyOnceWith("bot-1");
    expect(h.stopActivityReassert).not.toHaveBeenCalled();
  });
});
