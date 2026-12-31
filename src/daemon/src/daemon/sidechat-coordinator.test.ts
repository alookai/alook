import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CredentialBroker } from "../credentials/credential-broker.js";
import { LocalCloneRuntime, type CloneManagedSession, type CloneSessionEvent } from "../clones/runtime.js";
import { UnknownRuntimeError } from "../manager/agent-router.js";
import { DaemonSelfSleepScheduler } from "./daemon-self-sleep.js";
import { createSidechatCoordinator, isVerifiedOwnerDmThreadRef } from "./sidechat-coordinator.js";
import type { HostCommand } from "../server/contract.js";

const tmpDirs: string[] = [];
function makeTmp(prefix = "sidechat-coord-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type WakeCommand = Extract<HostCommand, { type: "agent:wake" }>;

function makeWake(
  channelId: string,
  channel: string,
  latestSeq: number,
  launchId = `launch_${latestSeq}`,
  runtime: "claude" | "codex-cli" | "agy" = "claude",
): WakeCommand {
  return {
    type: "agent:wake",
    agentId: "bot-1",
    launchId,
    config: {
      version: 1,
      runtime,
      model: { kind: "default" },
      mode: { kind: "default" },
    },
    unreadNotice: {
      kind: "unread_notice",
      channelId,
      channel,
      latestSeq,
      channelName: "Topic",
    },
  };
}

function makeFakeCloneSession(): CloneManagedSession & { sent: string[] } {
  const listeners = new Set<(ev: CloneSessionEvent) => void>();
  const sent: string[] = [];
  return {
    backendId: "claude",
    sent,
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async send({ text }) {
      sent.push(text);
      queueMicrotask(() => {
        for (const l of listeners) l({ type: "turn_started" });
        for (const l of listeners) l({ type: "turn_completed" });
      });
      return { delivered: true };
    },
    async close() {},
  };
}

describe("SidechatCoordinator", () => {
  it("serializes concurrent wakes per channelId to prevent soft-deleted recoverClone race", async () => {
    const stateDir = makeTmp("sc-state-");
    const mainDir = makeTmp("sc-main-");
    const voucherDir = makeTmp("sc-vch-");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1", voucherDir });
    const sessions: Array<ReturnType<typeof makeFakeCloneSession>> = [];
    const runtime = new LocalCloneRuntime({
      stateDir,
      broker,
      ownerDmHttp: { retryDelaysMs: [], fetchImpl: async () => new Response(null, { status: 400 }) },
      resolveMainAgent: () => ({
        handle: "Maia#6751",
        name: "Maia",
        workingDirectory: mainDir,
        runnerKey: "rk",
        online: true,
        capabilities: ["read"],
        backendId: "claude",
      }),
      openSession: async () => {
        const s = makeFakeCloneSession();
        sessions.push(s);
        return s;
      },
      deliverToMain: () => {},
    });

    try {
      // Seed a sidechat clone, then soft-delete it (preserving ownerDmChannelId).
      await runtime.wakeOrCreateSidechatClone("bot-1", "dm_ch_1", "/.dm/gus#1813/#42", 1, "Sidechat");
      const [created] = runtime.listActiveClones("bot-1");
      expect(created).toBeDefined();
      await runtime.deleteClone("bot-1", created!.handle, { preserveOwnerDm: true });
      expect(runtime.listActiveClones("bot-1")).toHaveLength(0);

      // Slow down recoverClone so concurrent wakes would race without per-channel serialization.
      let inFlightRecovers = 0;
      let maxConcurrentRecovers = 0;
      const origRecover = runtime.recoverClone.bind(runtime);
      runtime.recoverClone = async (...args) => {
        inFlightRecovers += 1;
        maxConcurrentRecovers = Math.max(maxConcurrentRecovers, inFlightRecovers);
        await new Promise((r) => setTimeout(r, 25));
        try {
          return await origRecover(...args);
        } finally {
          inFlightRecovers -= 1;
        }
      };

      const acks: Array<{ launchId: string; status: string }> = [];
      const sidechat = createSidechatCoordinator({
        botSync: {
          getBot: () => ({ name: "Maia", discriminator: "6751", runtime: "claude" }),
          ensureBotRuntime: vi.fn(async () => {}),
          seedBotRuntimeFallback: vi.fn(),
        },
        localClones: runtime,
        resolveOwnerHandle: () => "gus#1813",
        getChannel: () => ({
          reportWakeAck: async (info) => {
            acks.push({ launchId: info.launchId, status: info.status });
          },
        }),
      });

      const [r1, r2] = await Promise.all([
        sidechat.tryHandleWake(makeWake("dm_ch_1", "/.dm/gus#1813/#42", 2, "l2")),
        sidechat.tryHandleWake(makeWake("dm_ch_1", "/.dm/gus#1813/#42", 3, "l3")),
      ]);
      expect(r1).toBe(true);
      expect(r2).toBe(true);
      expect(maxConcurrentRecovers).toBe(1);
      expect(acks).toEqual([
        { launchId: "l2", status: "ok" },
        { launchId: "l3", status: "ok" },
      ]);
      expect(runtime.listActiveClones("bot-1")).toHaveLength(1);
    } finally {
      await runtime.closeAll();
    }
  });

  it("notifies selfSleepScheduler, runs ensureRuntimeHealthy self-heal, and fast-exits non-owners", async () => {
    let setTimerCount = 0;
    let clearTimerCount = 0;
    const onSleep = vi.fn();
    const selfSleep = new DaemonSelfSleepScheduler({
      onSleep,
      clock: {
        setTimer: () => {
          setTimerCount += 1;
          return setTimerCount as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimer: () => {
          clearTimerCount += 1;
        },
      },
    });
    selfSleep.start();
    expect(setTimerCount).toBe(1);

    let ownerHandle: string | undefined = "gus#1813";
    let healthyRuntimes = new Set<string>(["claude"]);
    const ensureRuntimeHealthy = vi.fn(async (id: string) => {
      healthyRuntimes.add(id);
      return true;
    });
    const sessionErrors: Array<Record<string, unknown>> = [];
    const wakeAcks: Array<Record<string, unknown>> = [];
    const wakeOrCreateSidechatClone = vi.fn(async () => true);

    const sidechat = createSidechatCoordinator({
      botSync: {
        getBot: () => ({ name: "Maia", discriminator: "6751", runtime: "agy" }),
        ensureBotRuntime: vi.fn(async () => {}),
        seedBotRuntimeFallback: vi.fn(),
      },
      localClones: {
        store: {
          findByOwnerDmChannelId: (_agentId: string, cid: string) =>
            cid === "dm_override"
              ? { record: { override: { backendId: "codex-cli" } }, deleted: false }
              : null,
        } as never,
        wakeOrCreateSidechatClone,
      },
      resolveOwnerHandle: () => ownerHandle,
      onBeforeAgent: async () => {
        if (ownerHandle === undefined) ownerHandle = "gus#1813";
      },
      isRuntimeHealthy: (id) => healthyRuntimes.has(id),
      ensureRuntimeHealthy,
      onWakeObserved: () => selfSleep.observeMessage(),
      getChannel: () => ({
        reportWakeAck: async (info) => { wakeAcks.push(info); },
        reportSessionError: async (frame) => { sessionErrors.push(frame); },
      }),
    });

    // 1. Warm non-owner fast-exit is strictly synchronous `false` (no Promise, no self-sleep reset).
    expect(isVerifiedOwnerDmThreadRef("/.dm/other#9999/#1", "gus#1813")).toBe(false);
    expect(isVerifiedOwnerDmThreadRef("not-a-ref", "gus#1813")).toBe(false);
    expect(sidechat.isOwnerDmWake({
      agentId: "bot-1",
      unreadNotice: { kind: "unread_notice", channel: "/.dm/gus#1813/#10", latestSeq: 1 },
    })).toBe(false);
    const nonOwnerRes = sidechat.tryHandleWake(makeWake("dm_other", "/.dm/other#9999/#1", 1, "l_non"));
    expect(nonOwnerRes).toBe(false);

    // 2. Owner DM wake resets self-sleep deadline AND self-heals unhealthy bot runtime `agy`.
    expect(await sidechat.tryHandleWake(makeWake("dm_1", "/.dm/gus#1813/#10", 1, "l_heal", "agy"))).toBe(true);
    expect(ensureRuntimeHealthy).toHaveBeenCalledWith("agy");
    expect(wakeAcks.at(-1)).toEqual({ agentId: "bot-1", launchId: "l_heal", status: "ok" });
    expect(clearTimerCount).toBeGreaterThanOrEqual(1);
    expect(setTimerCount).toBe(2);
    expect(onSleep).not.toHaveBeenCalled();

    // 3. Clone-overridden unhealthy runtime (`codex-cli`) triggers self-heal on `codex-cli`.
    expect(await sidechat.tryHandleWake(makeWake("dm_override", "/.dm/gus#1813/#11", 2, "l_ov", "agy"))).toBe(true);
    expect(ensureRuntimeHealthy).toHaveBeenCalledWith("codex-cli");

    // 4. Cold start (ownerHandle initially undefined) populates via onBeforeAgent and notifies onWakeObserved.
    ownerHandle = undefined;
    expect(await sidechat.tryHandleWake(makeWake("dm_cold", "/.dm/gus#1813/#12", 1, "l_cold", "agy"))).toBe(true);
    expect(wakeAcks.at(-1)).toEqual({ agentId: "bot-1", launchId: "l_cold", status: "ok" });

    // 4b. P2-3: cold-start non-owner DM thread enrolls cleanly and falls through (returns false) to main bot.
    ownerHandle = undefined;
    expect(await sidechat.tryHandleWake(makeWake("dm_cold_other", "/.dm/alice#9999/#7", 1, "l_cold_no", "agy")))
      .toBe(false);

    // 5. UnknownRuntimeError reports both session.error(runtime_not_available) and wake ack(bot_runtime_missing).
    wakeOrCreateSidechatClone.mockRejectedValueOnce(new UnknownRuntimeError("agy", ["claude"]));
    expect(await sidechat.tryHandleWake(makeWake("dm_err", "/.dm/gus#1813/#13", 1, "l_rt", "agy"))).toBe(true);
    expect(sessionErrors).toEqual([
      expect.objectContaining({
        type: "session.error",
        code: "runtime_not_available",
        agentId: "bot-1",
        launchId: "l_rt",
        payload: { requested: "agy", available: ["claude"] },
      }),
    ]);
    expect(wakeAcks.at(-1)).toMatchObject({
      agentId: "bot-1",
      launchId: "l_rt",
      status: "error",
      error: { code: "bot_runtime_missing" },
    });

    selfSleep.stop();
  });

  it("preserves queued sidechat wakes across main-bot reset/rollover and fences cold non-owner stop", async () => {
    let ownerHandle: string | undefined = "gus#1813";
    let modelSeenGen = 1;
    let lifecycleEpoch = 0;
    let alive = true;
    let releaseFirst!: () => void;
    let releaseEnroll!: () => void;
    const routedSeqs: number[] = [];
    const wakeAcks: Array<Record<string, unknown>> = [];

    const sidechat = createSidechatCoordinator({
      botSync: {
        getBot: () => ({ name: "Maia", discriminator: "6751", runtime: "claude" }),
        ensureBotRuntime: vi.fn(async () => {}),
        seedBotRuntimeFallback: vi.fn(),
      },
      localClones: {
        store: { findByOwnerDmChannelId: () => null } as never,
        wakeOrCreateSidechatClone: async (_agentId, _cid, _ref, seq) => {
          routedSeqs.push(seq);
          if (seq === 1) {
            await new Promise<void>((resolve) => {
              releaseFirst = resolve;
            });
          }
          return true;
        },
      },
      resolveOwnerHandle: () => ownerHandle,
      botWriteFence: {
        capture: (botId) => ({ botId, lifecycleEpoch, modelSeenGen }),
        check: (token, opts) => {
          if (!alive) return "removed";
          if (token.lifecycleEpoch !== lifecycleEpoch) return "stopped";
          if (opts?.checkModelSeen && token.modelSeenGen !== modelSeenGen) return "stopped";
          return "ok";
        },
      },
      onBeforeAgent: async () => {
        if (ownerHandle === undefined) {
          await new Promise<void>((resolve) => {
            releaseEnroll = resolve;
          });
          ownerHandle = "gus#1813";
        }
      },
      getChannel: () => ({
        reportWakeAck: async (info) => { wakeAcks.push(info); },
      }),
    });

    // 1. P1-2: main-bot modelSeenGen bump (reset/rollover) while wake 2 is queued MUST NOT drop wake 2.
    const w1 = sidechat.tryHandleWake(makeWake("dm_q", "/.dm/gus#1813/#20", 1, "l_q1"));
    await vi.waitFor(() => expect(releaseFirst).toBeTypeOf("function"));
    const w2 = sidechat.tryHandleWake(makeWake("dm_q", "/.dm/gus#1813/#20", 2, "l_q2"));
    modelSeenGen += 1;
    releaseFirst();
    expect(await Promise.all([w1, w2])).toEqual([true, true]);
    expect(routedSeqs).toEqual([1, 2]);
    expect(wakeAcks.slice(-2)).toEqual([
      { agentId: "bot-1", launchId: "l_q1", status: "ok" },
      { agentId: "bot-1", launchId: "l_q2", status: "ok" },
    ]);

    // 2. P2-1: cold-cache non-owner DM thread where agent:stop arrives during enroll MUST fence (not fall through).
    ownerHandle = undefined;
    const wColdStop = sidechat.tryHandleWake(makeWake("dm_other", "/.dm/alice#9999/#5", 1, "l_cold_stop"));
    await vi.waitFor(() => expect(releaseEnroll).toBeTypeOf("function"));
    lifecycleEpoch += 1;
    releaseEnroll();
    expect(await wColdStop).toBe(true);
    expect(wakeAcks.at(-1)).toEqual({ agentId: "bot-1", launchId: "l_cold_stop", status: "ok" });

    // 3. Cold-cache non-owner DM thread where bot:removed arrives during enroll reports bot_unknown.
    ownerHandle = undefined;
    releaseEnroll = undefined as never;
    const wColdRm = sidechat.tryHandleWake(makeWake("dm_other2", "/.dm/alice#9999/#6", 1, "l_cold_rm"));
    await vi.waitFor(() => expect(releaseEnroll).toBeTypeOf("function"));
    alive = false;
    releaseEnroll();
    expect(await wColdRm).toBe(true);
    expect(wakeAcks.at(-1)).toMatchObject({
      agentId: "bot-1",
      launchId: "l_cold_rm",
      status: "error",
      error: { code: "bot_unknown" },
    });

    // 4. Stop during ensureBotRuntime or ensureRuntimeHealthy fences cleanly before clone wake.
    alive = true;
    ownerHandle = "gus#1813";
    let stopAt: "runtime" | "heal" = "runtime";
    const wakeDuringStop = vi.fn(async () => true);
    const fencedSidechat = createSidechatCoordinator({
      botSync: {
        getBot: () => (
          stopAt === "runtime"
            ? { name: "M", discriminator: "1" }
            : { name: "M", discriminator: "1", runtime: "agy" }
        ),
        ensureBotRuntime: async () => { lifecycleEpoch += 1; },
        seedBotRuntimeFallback: vi.fn(),
      },
      localClones: {
        store: { findByOwnerDmChannelId: () => null } as never,
        wakeOrCreateSidechatClone: wakeDuringStop,
      },
      resolveOwnerHandle: () => ownerHandle,
      botWriteFence: {
        capture: (botId) => ({ botId, lifecycleEpoch, modelSeenGen }),
        check: (token) => (token.lifecycleEpoch !== lifecycleEpoch ? "stopped" : "ok"),
      },
      isRuntimeHealthy: () => false,
      ensureRuntimeHealthy: async () => {
        lifecycleEpoch += 1;
        return true;
      },
      getChannel: () => ({ reportWakeAck: async (info) => { wakeAcks.push(info); } }),
    });
    expect(await fencedSidechat.tryHandleWake(makeWake("dm_rt", "/.dm/gus#1813/#30", 1, "l_rt_stop"))).toBe(true);
    stopAt = "heal";
    expect(await fencedSidechat.tryHandleWake(makeWake("dm_hl", "/.dm/gus#1813/#31", 1, "l_hl_stop"))).toBe(true);
    expect(wakeDuringStop).not.toHaveBeenCalled();
  });
});
