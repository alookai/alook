import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAIN_BOT_CAPABILITIES, isOwnerDmSidechatRef } from "../credentials/bot-policy.js";
import { CredentialBroker, startCredentialProxy } from "../credentials/credential-proxy.js";
import { createDaemonRouter } from "../daemon/daemon-manager-wiring.js";
import { registerDaemonWsHandlers } from "../daemon/daemon-ws-handlers.js";
import { WsControlChannel } from "../server/ws-control-channel.js";
import { LocalCloneRuntime, type CloneManagedSession } from "./runtime.js";
import { SidechatCoordinator, computeOpaqueCloneId, matchCloneRecordById } from "./sidechat.js";
import { cleanupCloneWorkspace } from "./workspace.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function createFakeCloneSession(opts: {
  onSend?: (input: { text: string; steer?: boolean }) => Promise<{ delivered?: boolean } | void>;
} = {}) {
  const sent: Array<{ text: string; steer?: boolean }> = [];
  const listeners = new Set<(event: unknown) => void>();
  const emit = (event: unknown) => {
    for (const cb of [...listeners]) cb(event);
  };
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
      return await opts.onSend?.(input);
    },
    close: async () => {},
  };
  return { session, sent, emit };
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

    let currentOwnerHandle = "gus#1813";
    const makeRuntime = (extraOpts: { inactivityDeleteMs?: number } = {}) => new LocalCloneRuntime({
      stateDir,
      broker,
      idleTimeoutMs: 0,
      stuckTurnTimeoutMs: 0,
      ...(extraOpts.inactivityDeleteMs !== undefined ? { inactivityDeleteMs: extraOpts.inactivityDeleteMs } : {}),
      resolveMainAgent: () => ({
        handle: "Maia#6751",
        name: "Maia",
        ownerHandle: currentOwnerHandle,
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
    expect(rt1.store.resolveCloneById("bot_1", expectedOpaqueId)?.handle).toBe(created.handle);
    expect(matchCloneRecordById("bot_1", [created], "")).toBeNull();
    expect(matchCloneRecordById("bot_1", [created], created.handle)?.handle).toBe(created.handle);
    // P2 #4: listActiveClones defaults legacy origin to "bot"
    expect(rt1.listActiveClones("bot_1")[0]?.origin).toBe("bot");
    // C4: attachSidechat rejects blank fields, non-DM refs, and DM refs belonging to non-owner peers
    await expect(
      rt1.attachSidechat({ botId: "bot_1", channelId: "  ", channelRef: "/.dm/gus#1813/#1" }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_sidechat_attach" });
    await expect(
      rt1.attachSidechat({ botId: "bot_1", channelId: "ch_bad_peer", channelRef: "/.dm/stranger#9999/#1" }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_sidechat_attach" });
    await expect(
      rt1.attachSidechat({ botId: "bot_1", channelId: "ch_bad_srv", channelRef: "/demo#1234/general/#1" }),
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

    // P2 #1: Owner handle rename refreshes store + active voucher ownerDmRef on wakeCloneForOwnerDm
    currentOwnerHandle = "gus_renamed#1813";
    expect(rt1.wakeCloneForOwnerDm("bot_1", "ch_dm_42", { channel: "/.dm/gus_renamed#1813/#42", latestSeq: 1 })).toBe(true);
    expect(rt1.store.resolveCloneByOwnerDmChannelId("bot_1", "ch_dm_42")?.ownerDmRef).toBe("/.dm/gus_renamed#1813/#42");
    const afterRename = await fetch(`${proxy.url}/api/community/channels/resolve/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${liveVoucher}`, "content-type": "application/json" },
      body: JSON.stringify({ channel: "/.dm/gus_renamed#1813/#42", content: { text: "after rename" } }),
    });
    expect(afterRename.status).toBe(200);
    currentOwnerHandle = "gus#1813";
    expect(rt1.wakeCloneForOwnerDm("bot_1", "ch_dm_42", { channel: "/.dm/gus#1813/#42", latestSeq: 2 })).toBe(true);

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

    // Duplicate ownerDmChannelId on recover strips conflicting binding; attachSidechat refuses silent rebind hijack!
    await rt2.deleteClone("bot_1", ownerAttached.handle, { soft: true });
    // Bind a replacement clone to ch_dm_99 while old clone is soft-deleted
    const freshClone = await rt2.createClone("bot_1", "Replacement sidechat owner");
    expect(rt2.store.bindOwnerDm("bot_1", freshClone.handle, { channelId: "ch_dm_99", channelRef: "/.dm/gus#1813/#99" })).not.toBeNull();
    // Recover old clone -> MUST recover as local-only (ownerDmChannelId stripped so two active clones never own ch_dm_99!)
    rt2.recoverClone("bot_1", ownerAttached.handle);
    const recoveredOld = rt2.store.getClone("bot_1", ownerAttached.handle)!;
    expect(recoveredOld.ownerDmChannelId).toBeUndefined();
    expect(recoveredOld.ownerDmRef).toBeUndefined();
    expect(rt2.resolveCloneByOwnerDmChannelId("bot_1", "ch_dm_99")?.handle).toBe(freshClone.handle);

    // Passing freshClone's cloneId for a DIFFERENT channelId must NOT hijack freshClone off ch_dm_99!
    const freshOpaqueId = computeOpaqueCloneId("bot_1", freshClone.handle);
    const nonHijacked = await rt2.attachSidechat({
      botId: "bot_1",
      channelId: "ch_dm_200",
      channelRef: "/.dm/gus#1813/#200",
      title: "Separate sidechat",
      cloneId: freshOpaqueId,
      origin: "bot",
    });
    expect(nonHijacked.created).toBe(true);
    expect(nonHijacked.handle).not.toBe(freshClone.handle);
    expect(rt2.resolveCloneByOwnerDmChannelId("bot_1", "ch_dm_99")?.handle).toBe(freshClone.handle);
    expect(rt2.resolveCloneByOwnerDmChannelId("bot_1", "ch_dm_200")?.handle).toBe(nonHijacked.handle);
    // Direct store bindOwnerDm also refuses to rebind an already-bound clone or duplicate an active channelId
    expect(rt2.store.bindOwnerDm("bot_1", freshClone.handle, { channelId: "ch_dm_201", channelRef: "/.dm/gus#1813/#201" })).toBeNull();
    expect(rt2.store.bindOwnerDm("bot_1", recoveredOld.handle, { channelId: "ch_dm_99", channelRef: "/.dm/gus#1813/#99" })).toBeNull();

    // wipeAgent & closeAll clear pending SidechatCoordinator cloud wake notices cleanly
    const sidechatInternal = (rt2 as unknown as { sidechat: SidechatCoordinator }).sidechat;
    sidechatInternal.enqueueCloudWake("bot_1", freshClone.handle, { channelId: "ch_dm_99", channel: "/.dm/gus#1813/#99", latestSeq: 10 });
    sidechatInternal.enqueueCloudWake("bot_2", "Other#0001#1111", { channelId: "ch_dm_2", channel: "/.dm/gus#1813/#2", latestSeq: 1 });
    await rt2.wipeAgent("bot_1");
    expect(sidechatInternal.takePendingCloudWake("bot_1", freshClone.handle)).toBeNull();
    expect(sidechatInternal.takePendingCloudWake("bot_2", "Other#0001#1111")?.latestSeq).toBe(1);
    sidechatInternal.enqueueCloudWake("bot_2", "Other#0001#1111", { channelId: "ch_dm_2", channel: "/.dm/gus#1813/#2", latestSeq: 2 });
    await rt2.closeAll();
    expect(sidechatInternal.takePendingCloudWake("bot_2", "Other#0001#1111")).toBeNull();

    // Direct SidechatCoordinator helper coverage (restorePendingCloudWake / clearAgent / clearAll)
    const coord = new SidechatCoordinator();
    coord.restorePendingCloudWake("bot_x", "Maia#6751#1111", { channelId: "c1", channel: "/.dm/gus#1813/#1", latestSeq: 2 });
    coord.restorePendingCloudWake("bot_x", "Maia#6751#1111", { channelId: "c1", channel: "/.dm/gus#1813/#1", latestSeq: 5 });
    expect(coord.takePendingCloudWake("bot_x", "Maia#6751#1111")?.latestSeq).toBe(5);
    coord.enqueueCloudWake("bot_x", "Maia#6751#1111", { channelId: "c1", channel: "/.dm/gus#1813/#1", latestSeq: 6 });
    coord.clearAgent("bot_x");
    expect(coord.takePendingCloudWake("bot_x", "Maia#6751#1111")).toBeNull();
    coord.enqueueCloudWake("bot_y", "Maia#6751#2222", { channelId: "c2", channel: "/.dm/gus#1813/#2", latestSeq: 7 });
    coord.clearAll();
    expect(coord.takePendingCloudWake("bot_y", "Maia#6751#2222")).toBeNull();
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
    const sleepMessagesObserved: string[] = [];
    const runtime = new LocalCloneRuntime({
      stateDir: path.join(tmpDir, "clones-state"),
      broker,
      idleTimeoutMs: 0,
      stuckTurnTimeoutMs: 0,
      onCloudSidechatWakeAdmitted: (_agentId, _channelId, channelRef) => {
        sleepMessagesObserved.push(channelRef);
      },
      resolveMainAgent: () => ({
        handle: "Maia#6751",
        name: "Maia",
        ownerHandle: "gus#1813",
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
        Boolean(
          isOwnerDmSidechatRef(cmd.unreadNotice.channel, "gus#1813")
          || (cmd.unreadNotice.channelId && runtime.resolveCloneByOwnerDmChannelId(cmd.agentId, cmd.unreadNotice.channelId)),
        ),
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

    const downstreamCommandSpy = vi.fn();
    channel.onCommand(downstreamCommandSpy);

    const router = createDaemonRouter({
      opts: {
        runtimeReport: [{ id: "codex-cli", status: "healthy" }],
        hostname: "test-host",
        daemonVersion: "0.1.0",
        deviceFingerprint: "fp",
      },
      manager: {
        register: mainManagerRegister,
        deliver: mainManagerDeliver,
        snapshot: () => ({ agents: {} }),
        liveSessionReports: () => [],
        liveAgentActivities: () => [],
      } as never,
      channel,
      machineService: undefined as never,
      botSync: {
        ensureBotEnrolled,
        getBot: () => ({ name: "Maia", discriminator: "6751", ownerName: "gus", ownerDiscriminator: "1813" }),
      } as never,
      telemetry: {
        dailyTokenUsage: { timeZone: "UTC" },
        providerQuotaSnapshots: () => [],
        activeAgentIds: () => [],
        resyncActivities: () => [],
      } as never,
      localClones: runtime,
      e2eePubKey: "pk",
      hostFingerprint: "hfp",
      appendRecentContext: async (prompt) => prompt,
      log: { child: () => ({ info: () => {}, warn: warnLog, error: () => {}, debug: () => {} }) } as never,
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

    // 5. sidechat.attach + immediate agent:wake race while ensureBotEnrolled is still in-flight!
    const existingForRace = await runtime.createClone("bot_1", "Race target clone");
    const existingRaceId = computeOpaqueCloneId("bot_1", existingForRace.handle);
    let releaseEnroll!: () => void;
    ensureBotEnrolled.mockImplementationOnce(() => new Promise<void>((r) => { releaseEnroll = r; }));

    downstreamCommandSpy.mockClear();
    const raceAttachAccepted = await channel.ingestCommand({
      type: "sidechat.attach",
      botId: "bot_1",
      channelId: "ch_race_55",
      channelRef: "/.dm/gus#1813/#55",
      title: "Raced attach",
      cloneId: existingRaceId,
      origin: "bot",
    });
    expect(raceAttachAccepted).toBe(true);
    // sidechat.attach returned WS_CONTROL_COMMAND_CONSUMED so downstream listeners never received it
    expect(downstreamCommandSpy).not.toHaveBeenCalled();

    // Immediately fire agent:wake BEFORE ensureBotEnrolled completes!
    const wakePromise = channel.ingestCommand({
      type: "agent:wake",
      agentId: "bot_1",
      launchId: "launch_race_55",
      config: { runtime: "codex-cli" },
      unreadNotice: {
        kind: "unread_notice",
        channel: "/.dm/gus#1813/#55",
        channelId: "ch_race_55",
        latestSeq: 1,
      },
    });
    // Release enroll -> attach finishes binding existingForRace, then wake delivers to THAT exact clone (no duplicate!)
    releaseEnroll();
    await wakePromise;
    await vi.waitFor(() => {
      expect(cloneSessions.get(existingForRace.handle)?.sent.length).toBe(1);
    });
    expect(runtime.resolveCloneByOwnerDmChannelId("bot_1", "ch_race_55")?.handle).toBe(existingForRace.handle);
    expect(mainManagerDeliver).toHaveBeenCalledTimes(1);

    // 6. Unbound DM child thread agent:wake (offline creation) auto-attaches clone & delivers without waking main bot!
    await channel.ingestCommand({
      type: "agent:wake",
      agentId: "bot_1",
      launchId: "launch_offline_88",
      config: { runtime: "codex-cli" },
      unreadNotice: {
        kind: "unread_notice",
        channel: "/.dm/gus#1813/#88",
        channelId: "ch_offline_88",
        latestSeq: 4,
      },
    });
    await vi.waitFor(() => expect(runtime.resolveCloneByOwnerDmChannelId("bot_1", "ch_offline_88")).not.toBeNull());
    const offlineClone = runtime.resolveCloneByOwnerDmChannelId("bot_1", "ch_offline_88")!;
    await vi.waitFor(() => expect(cloneSessions.get(offlineClone.handle)?.sent.length).toBe(1));
    expect(mainManagerDeliver).toHaveBeenCalledTimes(1);

    // Soft-delete offlineClone, then wake again -> auto-RECOVERS the exact same clone (no duplicate spawned!)
    await runtime.deleteClone("bot_1", offlineClone.handle, { soft: true });
    expect(runtime.resolveCloneByOwnerDmChannelId("bot_1", "ch_offline_88")).toBeNull();
    await channel.ingestCommand({
      type: "agent:wake",
      agentId: "bot_1",
      launchId: "launch_recover_88",
      config: { runtime: "codex-cli" },
      unreadNotice: {
        kind: "unread_notice",
        channel: "/.dm/gus#1813/#88",
        channelId: "ch_offline_88",
        latestSeq: 5,
      },
    });
    await vi.waitFor(() => expect(runtime.resolveCloneByOwnerDmChannelId("bot_1", "ch_offline_88")?.handle).toBe(offlineClone.handle));
    expect(mainManagerDeliver).toHaveBeenCalledTimes(1);

    // 7. C6: Duplicate/stale latestSeq wakes are suppressed by watermark & advancing wakes observe selfSleepScheduler
    const admittedBeforeDup = sleepMessagesObserved.length;
    const sentBeforeDup = cloneSessions.get(offlineClone.handle)?.sent.length ?? 0;
    await channel.ingestCommand({
      type: "agent:wake",
      agentId: "bot_1",
      launchId: "launch_dup_88",
      config: { runtime: "codex-cli" },
      unreadNotice: {
        kind: "unread_notice",
        channel: "/.dm/gus#1813/#88",
        channelId: "ch_offline_88",
        latestSeq: 5,
      },
    });
    expect(sleepMessagesObserved.length).toBe(admittedBeforeDup);
    expect(cloneSessions.get(offlineClone.handle)?.sent.length).toBe(sentBeforeDup);

    // 8. C4 & C8: Verified owner DM sidechat without channelId never wakes main bot; non-owner DM thread never spawns owner sidechat
    const mainBeforeGuard = mainManagerDeliver.mock.calls.length;
    await channel.ingestCommand({
      type: "agent:wake",
      agentId: "bot_1",
      launchId: "launch_no_cid",
      config: { runtime: "codex-cli" },
      unreadNotice: {
        kind: "unread_notice",
        channel: "/.dm/gus#1813/#91",
        latestSeq: 1,
      },
    });
    expect(mainManagerDeliver).toHaveBeenCalledTimes(mainBeforeGuard);
    expect(runtime.resolveCloneByOwnerDmChannelId("bot_1", "ch_stranger_92")).toBeNull();
    await channel.ingestCommand({
      type: "agent:wake",
      agentId: "bot_1",
      launchId: "launch_stranger_92",
      config: { runtime: "codex-cli" },
      unreadNotice: {
        kind: "unread_notice",
        channel: "/.dm/stranger#9999/#92",
        channelId: "ch_stranger_92",
        latestSeq: 1,
      },
    });
    expect(runtime.resolveCloneByOwnerDmChannelId("bot_1", "ch_stranger_92")).toBeNull();

    // 9. Errors during sidechat.attach are caught & logged cleanly without crashing the daemon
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

  it("C5 + P2 #2: preserves pendingCloudWake across async turn_failed, stale-resume session_closed, steer_returned, and flushGen mismatch, and soft-deletes expired sidechat clones", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-sidechat-c5-"));
    const mainWorkdir = path.join(tmpDir, "main-wd");
    fs.mkdirSync(mainWorkdir, { recursive: true });

    const broker = new CredentialBroker({
      upstreamBaseUrl: "http://127.0.0.1:9",
      voucherDir: path.join(tmpDir, "vouchers"),
    });
    const sessions: Array<ReturnType<typeof createFakeCloneSession>> = [];
    let holdNextSteer: (() => void) | null = null;
    const runtime = new LocalCloneRuntime({
      stateDir: path.join(tmpDir, "clones-state"),
      broker,
      idleTimeoutMs: 0,
      stuckTurnTimeoutMs: 0,
      sendRetryBaseMs: 10,
      inactivityDeleteMs: 0,
      resolveMainAgent: () => ({
        handle: "Maia#6751",
        name: "Maia",
        ownerHandle: "gus#1813",
        runnerKey: "rk_c5",
        capabilities: [...MAIN_BOT_CAPABILITIES],
        online: true,
        workingDirectory: mainWorkdir,
      }),
      openSession: async () => {
        const fake = createFakeCloneSession({
          onSend: async (input) => {
            if (input.steer && holdNextSteer) {
              await new Promise<void>((r) => {
                const prev = holdNextSteer!;
                holdNextSteer = () => {
                  prev();
                  r();
                };
              });
            }
          },
        });
        sessions.push(fake);
        return fake.session;
      },
      deliverToMain: () => true,
    });
    cleanups.push(async () => {
      await runtime.closeAll();
      cleanupCloneWorkspace(tmpDir);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const attached = await runtime.attachSidechat({
      botId: "bot_1",
      channelId: "ch_c5_1",
      channelRef: "/.dm/gus#1813/#101",
      title: "Async recovery",
      origin: "owner",
    });

    // 1. Pre-start async turn_failed restores pendingCloudWake and retries automatically
    expect(runtime.wakeCloneForOwnerDm("bot_1", "ch_c5_1", { channel: "/.dm/gus#1813/#101", latestSeq: 1 })).toBe(true);
    await vi.waitFor(() => expect(sessions).toHaveLength(1));
    await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(1));
    sessions[0]!.emit({ type: "turn_failed", reason: "transient upstream 503" });
    await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(2));
    expect(sessions[0]!.sent[1]!.text).toContain("latest #1");

    // 2. Active turn + accepted steer cloudWake -> async steer_returned restores & re-delivers on turn_completed
    sessions[0]!.emit({ type: "session_started", externalSessionId: "ext_sid_1" });
    sessions[0]!.emit({ type: "turn_started" });
    expect(runtime.wakeCloneForOwnerDm("bot_1", "ch_c5_1", { channel: "/.dm/gus#1813/#101", latestSeq: 2 })).toBe(true);
    await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(3));
    expect(sessions[0]!.sent[2]!.steer).toBe(true);
    sessions[0]!.emit({ type: "steer_returned" });
    sessions[0]!.emit({ type: "turn_completed" });
    await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(4));
    expect(sessions[0]!.sent[3]!.text).toContain("latest #2");

    // 3. In-flight steer whose flushGen is bumped by turn_failed restores pendingCloudWake
    sessions[0]!.emit({ type: "turn_started" });
    holdNextSteer = () => {};
    expect(runtime.wakeCloneForOwnerDm("bot_1", "ch_c5_1", { channel: "/.dm/gus#1813/#101", latestSeq: 3 })).toBe(true);
    await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(5));
    // Bump flushGen mid-steer via turn_failed, then release the steer send promise
    sessions[0]!.emit({ type: "turn_failed", reason: "mid-turn error" });
    const releaseSteer = holdNextSteer!;
    holdNextSteer = null;
    releaseSteer();
    await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(6));
    expect(sessions[0]!.sent[5]!.text).toContain("latest #3");
    sessions[0]!.emit({ type: "turn_started" });
    sessions[0]!.emit({ type: "turn_completed" });

    // 4. Stale-resume session_closed restores pendingCloudWake and delivers on fresh fallback session
    await runtime.hibernateAgentClones("bot_1");
    expect(runtime.wakeCloneForOwnerDm("bot_1", "ch_c5_1", { channel: "/.dm/gus#1813/#101", latestSeq: 4 })).toBe(true);
    await vi.waitFor(() => expect(sessions).toHaveLength(2));
    await vi.waitFor(() => expect(sessions[1]!.sent).toHaveLength(1));
    sessions[1]!.emit({ type: "session_closed", reason: "stale session", code: "resume_failed" });
    await vi.waitFor(() => expect(sessions).toHaveLength(3));
    await vi.waitFor(() => expect(sessions[2]!.sent).toHaveLength(1));
    expect(sessions[2]!.sent[0]!.text).toContain("latest #4");

    // 5. P2 #2: Sidechat inactivity expiry soft-deletes (keeping clone recoverable for 72h) instead of hard-deleting
    const expiredRt = new LocalCloneRuntime({
      stateDir: path.join(tmpDir, "clones-state"),
      broker,
      idleTimeoutMs: 0,
      stuckTurnTimeoutMs: 0,
      inactivityDeleteMs: 1,
      resolveMainAgent: () => ({
        handle: "Maia#6751",
        name: "Maia",
        ownerHandle: "gus#1813",
        runnerKey: "rk_c5",
        capabilities: [...MAIN_BOT_CAPABILITIES],
        online: true,
        workingDirectory: mainWorkdir,
      }),
      openSession: async () => createFakeCloneSession().session,
      deliverToMain: () => true,
    });
    cleanups.push(async () => { await expiredRt.closeAll(); });
    // Touch clone activity into the past and trigger expiry sweep via listActiveClones
    await new Promise((r) => setTimeout(r, 15));
    expect(expiredRt.listActiveClones("bot_1")).toEqual([]);
    expect(expiredRt.listDeletedClones("bot_1").some((c) => c.handle === attached.handle)).toBe(true);
  });
});
