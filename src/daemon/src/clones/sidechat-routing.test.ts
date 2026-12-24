import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CredentialBroker, MAIN_BOT_CAPABILITIES, startCredentialProxy } from "../credentials/credential-proxy.js";
import { registerDaemonWsHandlers } from "../daemon/daemon-ws-handlers.js";
import { AgentRouter } from "../manager/agent-router.js";
import { WsControlChannel } from "../server/ws-control-channel.js";
import { LocalCloneRuntime, type CloneManagedSession } from "./runtime.js";
import { computeOpaqueCloneId, matchCloneRecordById } from "./sidechat.js";
import { cleanupCloneWorkspace } from "./workspace.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function createFakeCloneSession() {
  const sent: Array<{ text: string; steer?: boolean }> = [];
  const listeners = new Set<(event: unknown) => void>();
  const session: CloneManagedSession = {
    backendId: "codex-cli",
    configuredModel: "gpt-5.4",
    midTurnDelivery: "steer",
    onEvent: (cb) => {
      listeners.add(cb as (event: unknown) => void);
      return () => listeners.delete(cb as (event: unknown) => void);
    },
    send: async (input) => {
      sent.push(input);
    },
    close: async () => {},
  };
  return { session, sent };
}

describe("Clone Owner Sidechat persistence, hot-binding, sidechat.attach & agent:wake routing", () => {
  it("persists ownerDmChannelId/ownerDmRef/origin across restarts and 72h soft-delete/recover, resolves by opaque cloneId & channelId, and hot-updates active voucher scope", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-sidechat-store-"));
    const mainWorkdir = path.join(tmpDir, "main-wd");
    const stateDir = path.join(tmpDir, "clones-state");
    fs.mkdirSync(mainWorkdir, { recursive: true });

    const upstream = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ state: "sent", message: { seq: "#1", channel: "/.dm/gus#1813/#42" } }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (upstream.address() as { port: number }).port;

    const broker = new CredentialBroker({
      upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}`,
      voucherDir: path.join(tmpDir, "vouchers"),
    });
    const proxy = await startCredentialProxy(broker);

    let liveVoucher = "";
    const changedAgents: string[] = [];
    const mainWakes: string[] = [];

    const makeRuntime = () => new LocalCloneRuntime({
      stateDir,
      broker,
      idleTimeoutMs: 0,
      stuckTurnTimeoutMs: 0,
      resolveMainAgent: () => ({
        handle: "Maia#6751",
        name: "Maia",
        runnerKey: "rk_main",
        capabilities: [...MAIN_BOT_CAPABILITIES],
        online: true,
        workingDirectory: mainWorkdir,
      }),
      openSession: async ({ voucher }) => {
        liveVoucher = voucher.voucher;
        return createFakeCloneSession().session;
      },
      deliverToMain: (_agentId, msg) => {
        mainWakes.push(msg.text);
        return true;
      },
      onClonesChanged: (agentId) => changedAgents.push(agentId),
    });

    const rt1 = makeRuntime();
    cleanups.push(async () => {
      await rt1.closeAll();
      await proxy.close();
      await new Promise<void>((r) => upstream.close(() => r()));
      cleanupCloneWorkspace(tmpDir);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // 1. Create a background bot clone (unbound -> 403 scope_denied on Sidechat send)
    const created = await rt1.createClone("bot_1", "Investigate PR");
    expect(liveVoucher).toBeTruthy();

    // Verify computeOpaqueCloneId matches exact ws-do SHA-256 formula
    const expectedOpaqueId = `c_${crypto.createHash("sha256").update(`bot_1\u0000${created.handle.toLowerCase()}`).digest().subarray(0, 8).toString("hex")}`;
    expect(computeOpaqueCloneId("bot_1", created.handle)).toBe(expectedOpaqueId);
    expect(rt1.resolveCloneById("bot_1", expectedOpaqueId)?.handle).toBe(created.handle);
    expect(matchCloneRecordById("bot_1", [created], "")).toBeNull();
    expect(matchCloneRecordById("bot_1", [created], created.handle)?.handle).toBe(created.handle);
    await expect(
      rt1.attachSidechat({ botId: "bot_1", channelId: "  ", channelRef: "/.dm/gus#1813/#1" }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_sidechat_attach" });

    expect(rt1.hasUnreadForClone("bot_1", created.handle)).toBe(false);
    rt1.sendMessage("bot_1", { isMain: true }, { threadSeq: null, text: `@${created.handle} unread check` });
    expect(rt1.hasUnreadForClone("bot_1", created.handle)).toBe(true);
    rt1.pullInbox("bot_1", { isMain: false, cloneHandle: created.handle });
    expect(rt1.hasUnreadForClone("bot_1", created.handle)).toBe(false);

    const beforeBind = await fetch(`${proxy.url}/api/community/channels/resolve/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${liveVoucher}`, "content-type": "application/json" },
      body: JSON.stringify({ channel: "/.dm/gus#1813/#42", content: { text: "before bind" } }),
    });
    expect(beforeBind.status).toBe(403);
    expect(await beforeBind.json()).toMatchObject({ code: "scope_denied" });

    // 2. Hot-bind via attachSidechat(cloneId) -> immediately allows Sidechat writes without restarting!
    changedAgents.length = 0;
    const attached = await rt1.attachSidechat({
      botId: "bot_1",
      channelId: "ch_dm_42",
      channelRef: "/.dm/gus#1813/#42",
      title: "Investigate PR",
      cloneId: expectedOpaqueId,
      origin: "bot",
    });
    expect(attached).toEqual({
      handle: created.handle,
      cloneId: expectedOpaqueId,
      created: false,
      ownerDmChannelId: "ch_dm_42",
      ownerDmRef: "/.dm/gus#1813/#42",
      origin: "bot",
    });
    expect(changedAgents).toEqual(["bot_1"]);
    expect(rt1.resolveCloneByOwnerDmChannelId("bot_1", "ch_dm_42")?.handle).toBe(created.handle);

    const afterBind = await fetch(`${proxy.url}/api/community/channels/resolve/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${liveVoucher}`, "content-type": "application/json" },
      body: JSON.stringify({ channel: "/.dm/gus#1813/#42", content: { text: "after bind" } }),
    });
    expect(afterBind.status).toBe(200);

    // 3. Owner clicked "New sidechat" (attachSidechat without cloneId) -> creates origin:"owner" + notifies main bot!
    const ownerAttached = await rt1.attachSidechat({
      botId: "bot_1",
      channelId: "ch_dm_99",
      channelRef: "/.dm/gus#1813/#99",
      title: "Debug prod latency",
      origin: "owner",
    });
    expect(ownerAttached.created).toBe(true);
    expect(ownerAttached.origin).toBe("owner");
    expect(rt1.resolveCloneByOwnerDmChannelId("bot_1", "ch_dm_99")?.handle).toBe(ownerAttached.handle);
    expect(mainWakes.some((w) => w.includes("/.dm/gus#1813/#99") && w.includes(ownerAttached.handle))).toBe(true);

    // Repeat attachSidechat for same channelId is strictly idempotent (created: false)
    const idempotent = await rt1.attachSidechat({
      botId: "bot_1",
      channelId: "ch_dm_99",
      channelRef: "/.dm/gus#1813/#99",
      title: "Debug prod latency",
      origin: "owner",
    });
    expect(idempotent.created).toBe(false);
    expect(idempotent.handle).toBe(ownerAttached.handle);

    // listActiveClones & listCloneSnapshots expose ownerDmRef/dmChannelId/dmChannelRef/origin for both clones
    const listed = rt1.listActiveClones("bot_1");
    expect(listed).toHaveLength(2);
    expect(listed).toEqual(expect.arrayContaining([
      expect.objectContaining({ handle: created.handle, ownerDmChannelId: "ch_dm_42", ownerDmRef: "/.dm/gus#1813/#42", origin: "bot" }),
      expect.objectContaining({ handle: ownerAttached.handle, ownerDmChannelId: "ch_dm_99", ownerDmRef: "/.dm/gus#1813/#99", origin: "owner" }),
    ]));
    expect(rt1.listCloneSnapshots("bot_1")).toEqual(expect.arrayContaining([
      expect.objectContaining({ handle: created.handle, dmChannelId: "ch_dm_42", dmChannelRef: "/.dm/gus#1813/#42", origin: "bot" }),
      expect.objectContaining({ handle: ownerAttached.handle, dmChannelId: "ch_dm_99", dmChannelRef: "/.dm/gus#1813/#99", origin: "owner" }),
    ]));

    // 4. Soft-delete & recover preserves ownerDmChannelId/ownerDmRef/origin
    await rt1.deleteClone("bot_1", ownerAttached.handle);
    expect(rt1.resolveCloneByOwnerDmChannelId("bot_1", "ch_dm_99")).toBeNull();
    rt1.recoverClone("bot_1", ownerAttached.handle);
    expect(rt1.resolveCloneByOwnerDmChannelId("bot_1", "ch_dm_99")).toMatchObject({
      handle: ownerAttached.handle,
      ownerDmChannelId: "ch_dm_99",
      ownerDmRef: "/.dm/gus#1813/#99",
      origin: "owner",
    });

    // 5. Persistence across cold restart
    await rt1.closeAll();
    const rt2 = makeRuntime();
    cleanups.push(() => rt2.closeAll());
    expect(rt2.resolveCloneByOwnerDmChannelId("bot_1", "ch_dm_42")).toMatchObject({
      handle: created.handle,
      ownerDmChannelId: "ch_dm_42",
      ownerDmRef: "/.dm/gus#1813/#42",
      origin: "bot",
    });
    expect(rt2.resolveCloneByOwnerDmChannelId("bot_1", "ch_dm_99")).toMatchObject({
      handle: ownerAttached.handle,
      ownerDmChannelId: "ch_dm_99",
      ownerDmRef: "/.dm/gus#1813/#99",
      origin: "owner",
    });
  });

  it("handles WS sidechat.attach frames and routes agent:wake by channelId strictly to the bound clone without waking main bot or stalling WakeCoordinator", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-sidechat-ws-"));
    const mainWorkdir = path.join(tmpDir, "main-wd");
    fs.mkdirSync(mainWorkdir, { recursive: true });

    const broker = new CredentialBroker({
      upstreamBaseUrl: "http://127.0.0.1:9",
      voucherDir: path.join(tmpDir, "vouchers"),
    });
    const cloneSessions = new Map<string, ReturnType<typeof createFakeCloneSession>>();
    const mainWakes: string[] = [];
    const runtime = new LocalCloneRuntime({
      stateDir: path.join(tmpDir, "clones-state"),
      broker,
      idleTimeoutMs: 0,
      stuckTurnTimeoutMs: 0,
      resolveMainAgent: () => ({
        handle: "Maia#6751",
        name: "Maia",
        runnerKey: "rk_ws",
        capabilities: [...MAIN_BOT_CAPABILITIES],
        online: true,
        workingDirectory: mainWorkdir,
      }),
      openSession: async ({ clone }) => {
        const fake = createFakeCloneSession();
        cloneSessions.set(clone.handle, fake);
        return fake.session;
      },
      deliverToMain: (_agentId, msg) => {
        mainWakes.push(msg.text);
        return true;
      },
    });
    cleanups.push(async () => {
      await runtime.closeAll();
      cleanupCloneWorkspace(tmpDir);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const sentFrames: Array<Record<string, unknown>> = [];
    const channel = new WsControlChannel({
      url: "ws://127.0.0.1:9",
      webSocketFactory: () => {
        const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
        const sock = {
          on: (ev: string, fn: (...args: unknown[]) => void) => {
            const list = listeners.get(ev) ?? [];
            list.push(fn);
            listeners.set(ev, list);
          },
          send: (data: string) => {
            sentFrames.push(JSON.parse(data) as Record<string, unknown>);
          },
          close: () => {},
          ping: () => {},
        };
        queueMicrotask(() => {
          for (const fn of listeners.get("open") ?? []) fn();
        });
        return sock as never;
      },
      shouldBypassWakeCoordinator: (cmd) =>
        Boolean(cmd.unreadNotice.channelId && runtime.resolveCloneByOwnerDmChannelId(cmd.agentId, cmd.unreadNotice.channelId)),
    });
    channel.connect();
    await vi.waitFor(() => expect(channel.status).toBe("open"));

    const ensureBotEnrolled = vi.fn(async () => {});
    const mainManagerDeliver = vi.fn(() => true);
    const mainManagerRegister = vi.fn();

    const warnLog = vi.fn();
    registerDaemonWsHandlers({
      opts: { serverUrl: "http://127.0.0.1:9", machineKey: "cmk_test" },
      channel,
      imConnectorManager: { handleCommand: async () => {}, syncTriggers: () => {} } as never,
      localPiiStore: { manage: async () => ({ status: "ok" }) } as never,
      inboxAckBeacons: { clearAgent: () => {} } as never,
      selfSleepScheduler: null,
      botSync: {
        hasBot: () => true,
        isAllowedRemoteBot: () => false,
        ensureBotEnrolled,
        handleBotFrame: () => {},
        listMyBotsHttp: async () => [],
      } as never,
      recovery: {
        bumpServerWakeEpoch: () => {},
        bumpLocalMessageEpoch: () => {},
        clearInterruptedTurnBestEffort: () => {},
        restoreLocalWork: async () => {},
        resyncPendingDiagnostics: async () => {},
      } as never,
      stopSignal: new AbortController().signal,
      log: { info: () => {}, warn: warnLog, error: () => {}, debug: () => {} } as never,
      isStopping: () => false,
      getFollowWatchdog: () => null,
      getLocalClones: () => ({
        runtime,
        setProxyUrl: () => {},
        deliverLocalPromptToMain: async () => true,
        onBotCommand: async () => {},
      }),
      invalidateAgentUnreadBoundary: () => {},
      refreshMachineQuotas: () => {},
    });

    const router = new AgentRouter({
      manager: {
        register: mainManagerRegister,
        deliver: mainManagerDeliver,
        snapshot: () => ({ agents: {} }),
        liveSessionReports: () => [],
        liveAgentActivities: () => [],
      } as never,
      channel,
      runtimeReport: [{ id: "codex-cli", status: "healthy" }],
      onBeforeAgent: ensureBotEnrolled,
      routeWakeToClone: async (cmd) => {
        const channelId = cmd.unreadNotice.channelId;
        if (!channelId || !runtime.resolveCloneByOwnerDmChannelId(cmd.agentId, channelId)) return false;
        await ensureBotEnrolled(cmd.agentId);
        return runtime.wakeCloneForOwnerDm(cmd.agentId, channelId, {
          channel: cmd.unreadNotice.channel,
          latestSeq: cmd.unreadNotice.latestSeq,
        });
      },
    });
    await router.start();

    // 1. Malformed sidechat.attach frame is safely rejected without throwing
    expect(await channel.ingestCommand({ type: "sidechat.attach", botId: "" })).toBe(false);

    // 2. Valid WS sidechat.attach creates owner sidechat clone & notifies main bot
    const accepted = await channel.ingestCommand({
      type: "sidechat.attach",
      botId: "bot_1",
      channelId: "ch_sidechat_77",
      channelRef: "/.dm/gus#1813/#77",
      title: "Live sidechat",
      origin: "owner",
    });
    expect(accepted).toBe(true);
    await vi.waitFor(() => expect(runtime.resolveCloneByOwnerDmChannelId("bot_1", "ch_sidechat_77")).not.toBeNull());
    const boundRecord = runtime.resolveCloneByOwnerDmChannelId("bot_1", "ch_sidechat_77")!;
    expect(mainWakes.some((w) => w.includes("/.dm/gus#1813/#77"))).toBe(true);

    // 3. agent:wake targeting ch_sidechat_77 routes ONLY to the bound clone (NOT main bot!)
    await channel.ingestCommand({
      type: "agent:wake",
      agentId: "bot_1",
      launchId: "launch_sidechat_1",
      config: { runtime: "codex-cli" },
      unreadNotice: {
        kind: "unread_notice",
        channel: "/.dm/gus#1813/#77",
        channelId: "ch_sidechat_77",
        latestSeq: 3,
      },
    });

    await vi.waitFor(() => {
      const fake = cloneSessions.get(boundRecord.handle);
      expect(fake?.sent.length).toBe(1);
    });
    expect(cloneSessions.get(boundRecord.handle)!.sent[0]!.text).toContain("/.dm/gus#1813/#77");
    expect(cloneSessions.get(boundRecord.handle)!.sent[0]!.text).toContain("latest #3");
    expect(mainManagerDeliver).not.toHaveBeenCalled();
    expect(sentFrames).toContainEqual({
      type: "agent_wake_ack",
      agentId: "bot_1",
      launchId: "launch_sidechat_1",
      status: "ok",
    });

    // 4. Subsequent agent:wake for a normal main-bot channel is NOT blocked by WakeCoordinator and wakes main bot!
    await channel.ingestCommand({
      type: "agent:wake",
      agentId: "bot_1",
      launchId: "launch_main_1",
      config: { runtime: "codex-cli" },
      unreadNotice: {
        kind: "unread_notice",
        channel: "/demo#1234/general",
        channelId: "ch_general_1",
        latestSeq: 12,
      },
    });
    await vi.waitFor(() => expect(mainManagerDeliver).toHaveBeenCalledTimes(1));
    expect(sentFrames).toContainEqual({
      type: "agent_wake_ack",
      agentId: "bot_1",
      launchId: "launch_main_1",
      status: "ok",
    });

    // 5. Errors during sidechat.attach are caught & logged cleanly without crashing the daemon
    ensureBotEnrolled.mockRejectedValueOnce(new Error("enroll failed"));
    const errAccepted = await channel.ingestCommand({
      type: "sidechat.attach",
      botId: "bot_1",
      channelId: "ch_sidechat_err",
      channelRef: "/.dm/gus#1813/#999",
      title: "Error case",
      origin: "owner",
    });
    expect(errAccepted).toBe(true);
    await vi.waitFor(() => expect(warnLog).toHaveBeenCalled());
  });
});
