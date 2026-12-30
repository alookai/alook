import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostCommand } from "@alook/shared";
import { DaemonGateway } from "../auth/daemon-gateway.js";
import { OwnerTrustStore } from "../auth/owner-trust-store.js";
import {
  generateEd25519KeyPair,
  makeTempDirFactory,
  signOwnerMessage,
} from "../auth/owner-auth.test-helpers.js";
import { InboxAckBeaconStore } from "../credentials/inbox-ack-beacon-store.js";
import { OWNER_VERIFY_MAX_BUFFER_BYTES } from "../credentials/json-response-pipeline.js";
import { WS_CONTROL_COMMAND_CONSUMED } from "../server/ws-control-channel.js";
import { createPrepareUnreadDelivery, type DaemonUnreadDeliveryDeps } from "./daemon-unread-wiring.js";
import { registerDaemonWsHandlers, type RegisterDaemonWsHandlersDeps } from "./daemon-ws-handlers.js";

const tmp = makeTempDirFactory("alook-ws-unread-cov-");
const OWNER_ID = "owner_wu_1";
const MACHINE_ID = "cm_wu_1234567890";

afterEach(() => {
  tmp.cleanup();
  vi.restoreAllMocks();
});

describe("daemon-ws-handlers coverage — pinned rejections, teardown pin clear warn, IM delta", () => {
  it("reports structured error frames on rejected owner-gated WS commands and handles IM delta/delete", async () => {
    const dir = tmp.mkDir();
    const root = generateEd25519KeyPair();
    const store = new OwnerTrustStore({ daemonDir: dir, machineId: MACHINE_ID });
    store.bootstrap({
      ownerUserId: OWNER_ID,
      ownerRootPubKey: root.pubKey,
      seedBotIds: ["bot_1"],
      seedImTriggers: [{
        triggerId: "tr_wx",
        botId: "bot_1",
        provider: "wechat",
        enabled: true,
        name: "WX",
        accessPolicy: "allowlist",
        allowedSenders: ["alice"],
        instruction: "help",
      }],
    });
    const gateway = new DaemonGateway(store);

    const listeners: Array<(cmd: HostCommand) => unknown> = [];
    let onRejected: ((cmd: HostCommand, err: { code: string; error: string }) => void) | undefined;
    const reports = {
      localTriggers: vi.fn(),
      accounts: vi.fn(),
      emailApprove: vi.fn(),
      emailConnect: vi.fn(),
      imStatus: vi.fn(),
    };
    const warn = vi.fn();
    const imHandleCommand = vi.fn(async () => {});
    const imTriggerCfg = {
      triggerId: "tr_wx",
      botId: "bot_1",
      provider: "wechat" as const,
      enabled: true,
      name: "WX",
      accessPolicy: "allowlist" as const,
      allowedSenders: ["alice"],
      instruction: "help",
    };

    registerDaemonWsHandlers({
      opts: { serverUrl: "https://api.example.test", machineKey: "mk_1" },
      channel: {
        onCommand: (cb: (cmd: HostCommand) => unknown) => { listeners.push(cb); },
        setOwnerIngressRejectionHandler: (cb: (cmd: HostCommand, err: { code: string; error: string }) => void) => {
          onRejected = cb;
        },
        onWakeDesiredAdvance: vi.fn(),
        onOpen: vi.fn(),
        onClose: vi.fn(),
        reportLocalTriggersResult: reports.localTriggers,
        reportPiiResult: vi.fn(),
        reportAccountsResult: reports.accounts,
        reportImStatus: reports.imStatus,
        reportEmailConnectResult: reports.emailConnect,
        reportEmailApproveSendResult: reports.emailApprove,
        reportRuntimeModels: vi.fn(),
        reportMachineUpdateStatus: vi.fn(),
        reportMachineTunnelRes: vi.fn(),
        invalidateAgentWakeCoverage: vi.fn(),
      },
      imConnectorManager: {
        handleCommand: imHandleCommand,
        hasTrigger: () => true,
        syncTriggers: vi.fn(),
        getTriggerConfig: () => imTriggerCfg,
      },
      localPiiStore: { manage: vi.fn() },
      localTriggers: undefined,
      inboxAckBeacons: { clearAgent: vi.fn() },
      selfSleepScheduler: null,
      botSync: {
        listMyBotsHttp: vi.fn(async () => []),
        hasBot: () => true,
        handleBotFrame: vi.fn(),
        listBotIds: () => ["bot_1"],
        isBotCacheReady: () => true,
        getEnrolledKey: () => undefined,
        enrollAgent: vi.fn(async () => "rk_1"),
      },
      recovery: {},
      stopSignal: new AbortController().signal,
      log: { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn(), child: vi.fn() },
      isStopping: () => false,
      getFollowWatchdog: () => null,
      invalidateAgentUnreadBoundary: vi.fn(),
      refreshMachineQuotas: vi.fn(),
      ownerIngress: gateway,
      resolvePinStore: () => ({
        clear: () => { throw new Error("pin clear fail"); },
      }),
    } as unknown as RegisterDaemonWsHandlersDeps);

    const dispatch = (cmd: HostCommand) => {
      for (const fn of listeners) {
        if (fn(cmd) === WS_CONTROL_COMMAND_CONSUMED) break;
      }
    };

    // All 5 unsigned owner-gated WS command rejections via onCommandRejected
    const rejErr = { code: "OWNER_SIG_REQUIRED", error: "signature required" };
    onRejected?.({
      type: "local_triggers:manage",
      requestId: "r_lt",
      botId: "bot_1",
      operation: { action: "delete", triggerId: "t1" },
    } as HostCommand, rejErr);
    expect(reports.localTriggers).toHaveBeenCalledWith(expect.objectContaining({ requestId: "r_lt" }));

    onRejected?.({
      type: "accounts:manage",
      requestId: "r_ac",
      operation: { type: "remove", poolId: "claude", expectedRevision: 1, accountId: "a1" },
    } as HostCommand, rejErr);
    expect(reports.accounts).toHaveBeenCalledWith(expect.objectContaining({ requestId: "r_ac" }));

    onRejected?.({
      type: "email:approve_send",
      requestId: "r_ea",
      botId: "bot_1",
      approvalId: "ap_1",
      decision: "approve",
      digest: "sha256:abc",
    } as HostCommand, rejErr);
    expect(reports.emailApprove).toHaveBeenCalledWith(expect.objectContaining({ requestId: "r_ea", ok: false }));

    onRejected?.({
      type: "email:connect",
      requestId: "r_ec",
      botId: "bot_1",
      triggerId: "tr_gm",
      provider: "gmail",
      accountEmail: "me@example.com",
    } as HostCommand, rejErr);
    expect(reports.emailConnect).toHaveBeenCalledWith(expect.objectContaining({ requestId: "r_ec", ok: false }));

    onRejected?.({
      type: "im:qr_start",
      requestId: "r_qr",
      botId: "bot_1",
      triggerId: "tr_wx",
      provider: "wechat",
    } as HostCommand, rejErr);
    expect(reports.imStatus).toHaveBeenCalledWith(expect.objectContaining({ status: "error" }));

    // im:config_sync set_enabled + allow_sender + upsert + delete + rejection warn
    imHandleCommand.mockResolvedValueOnce(undefined);
    dispatch({
      type: "im:config_sync",
      action: "set_enabled",
      botId: "bot_1",
      triggerId: "tr_wx",
      enabled: false,
    } as HostCommand);
    await new Promise((r) => setTimeout(r, 10));
    expect(imHandleCommand).toHaveBeenCalled();

    // im:config_sync allow_sender without merged ceiling (uses getTriggerConfig fallback) + rejection logs warn
    imHandleCommand.mockRejectedValueOnce(new Error("delta fail"));
    dispatch({
      type: "im:config_sync",
      action: "allow_sender",
      botId: "bot_1",
      triggerId: "tr_unknown_in_store",
      senderId: "bob",
    } as HostCommand);
    await new Promise((r) => setTimeout(r, 10));
    expect(warn).toHaveBeenCalled();

    // im:config_sync upsert (records authorized IM policy) & failure catch
    imHandleCommand.mockResolvedValueOnce(undefined);
    dispatch({
      type: "im:config_sync",
      action: "upsert",
      ...imTriggerCfg,
    } as HostCommand);
    await new Promise((r) => setTimeout(r, 10));

    imHandleCommand.mockRejectedValueOnce(new Error("upsert fail"));
    dispatch({
      type: "im:config_sync",
      action: "upsert",
      ...imTriggerCfg,
    } as HostCommand);
    await new Promise((r) => setTimeout(r, 10));

    // local_clones:teardown_remote where resolvePinStore().clear throws -> logs warn
    dispatch({
      type: "local_clones:teardown_remote",
      agentId: "bot_1",
    } as HostCommand);
    await new Promise((r) => setTimeout(r, 10));
  });
});

describe("daemon-unread-wiring coverage — streaming overflow, text() fallback, spoofed ack fetch, autoAck watermarks", () => {
  it("covers stream overflow, text() fallback, best-effort spoofed ack with direct fetch, and autoAck watermarks", async () => {
    const dir = tmp.mkDir();
    const now = Date.now();
    const root = generateEd25519KeyPair();
    const store = new OwnerTrustStore({ daemonDir: dir, machineId: MACHINE_ID, now: () => now });
    store.bootstrap({
      ownerUserId: OWNER_ID,
      ownerRootPubKey: root.pubKey,
      ownerHandle: "gus#1813",
      seedBotIds: ["bot_1"],
    });
    const gateway = new DaemonGateway(store);
    const recordSpy = vi.spyOn(gateway, "recordInboxAckedCursors");

    const signedOk = signOwnerMessage({
      signer: root,
      ownerUserId: OWNER_ID,
      sender: "@gus#1813",
      channel: "/srv#1234/gen",
      text: "legit",
      clientMsgId: "cm_wu_1",
      iat: now,
      seq: "#10",
    });
    const spoofed = {
      seq: "#9",
      channel: "/srv#1234/gen",
      sender: "@gus#1813",
      time: new Date(now).toISOString(),
      relation: "owner",
      content: { text: "spoof" },
      _authorId: OWNER_ID,
    };

    const fetchMock = vi.spyOn(globalThis, "fetch");
    const warn = vi.fn();

    const makeController = (proxyFetch: (path: string, init: RequestInit) => Promise<Response>, usePool: boolean) =>
      createPrepareUnreadDelivery({
        serverUrl: "https://api.example.test",
        useProxyUpstreamPool: usePool,
        stopSignal: new AbortController().signal,
        proxy: { fetchUpstream: proxyFetch },
        inboxAckBeacons: new InboxAckBeaconStore(),
        log: { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() },
        isStopping: () => false,
        getEnrolledKey: () => "rk_1",
        getChannel: () => ({
          modelSeenGeneration: () => 1,
          beginInboxPull: () => "tok_1",
          finishInboxPull: vi.fn(),
          recordAccepted: vi.fn(),
          recordReturned: vi.fn(),
        }),
        getFollowWatchdog: () => null,
        ownerIngress: gateway,
        resolveOwnerHandle: () => "@gus#1813",
        resolveBotHandle: () => "@Alli#0001",
      } as unknown as DaemonUnreadDeliveryDeps);

    // 1. Streaming body exceeding OWNER_VERIFY_MAX_BUFFER_BYTES -> cancels reader & returns fallback
    const cancelSpy = vi.fn(async () => {});
    const bigChunk = new Uint8Array(OWNER_VERIFY_MAX_BUFFER_BYTES + 16);
    const fakeStreamRes = {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      body: {
        getReader: () => ({
          read: vi.fn().mockResolvedValueOnce({ done: false, value: bigChunk }),
          cancel: cancelSpy,
          releaseLock: vi.fn(),
        }),
      },
    } as unknown as Response;
    const ctrl1 = makeController(async () => fakeStreamRes, true);
    const res1 = await ctrl1("bot_1", {
      type: "unread",
      unreadLaunchId: "ul_1",
      notice: { count: 1, channels: ["/srv#1234/gen"] },
      text: "Check unread",
    } as never, { delivery: "prompt" });
    expect(res1.kind).toBe("deliver");
    expect(cancelSpy).toHaveBeenCalled();

    // 2. Fallback res.text() path (no .body) + spoofed message ack via direct fetch (throwing -> warns) + autoAck watermark!
    const fakeTextRes = {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      body: null,
      text: async () => JSON.stringify({
        messages: [spoofed, signedOk],
        hasMore: false,
        ackCursors: [{ channel: "/srv#1234/gen", channelId: "ch_1", seq: 10 }],
      }),
    } as unknown as Response;
    const ctrl2 = makeController(async () => fakeTextRes, false);
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(fakeTextRes)
      .mockRejectedValueOnce(new Error("ack net err"));
    const res2 = await ctrl2("bot_1", {
      type: "unread",
      unreadLaunchId: "ul_2",
      notice: { count: 2, channels: ["/srv#1234/gen"] },
      text: "Check unread",
    } as never, { delivery: "prompt" });
    expect(res2.kind).toBe("deliver");
    if (res2.kind === "deliver") res2.onAccepted?.();
    expect(recordSpy).toHaveBeenCalledWith("bot_1", [{ channel: "/srv#1234/gen", seq: 10 }]);

    // 3. Non-autoAck ("steer") pull with spoofed message triggers best-effort direct fetch ack + warn on failure
    const fakeSteerRes = {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      body: null,
      text: async () => JSON.stringify({
        messages: [spoofed],
        hasMore: false,
      }),
    } as unknown as Response;
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(fakeSteerRes)
      .mockRejectedValueOnce(new Error("ack net err"));
    const res3 = await ctrl2("bot_1", {
      type: "unread",
      unreadLaunchId: "ul_3",
      notice: { count: 1, channels: ["/srv#1234/gen"] },
      text: "Check unread",
    } as never, { delivery: "steer" });
    expect(res3.kind).toBe("skip");
    await new Promise((r) => setTimeout(r, 10));
    expect(warn).toHaveBeenCalled();
  });
});
