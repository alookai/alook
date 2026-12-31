import * as crypto from "node:crypto";
import * as fs from "node:fs";
import type * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LOCAL_MAIL_PATH } from "@alook/shared";
import { parseAnalyticsEvent } from "@alook/shared/analytics";
import { AccountLoginManager } from "../accounts/account-login.js";
import { AccountStore } from "../accounts/account-store.js";
import { loadOrCreateMachineE2eeKey, sealTunnelReq } from "../clones/e2ee.js";
import { PeerKeyPinStore, TunnelReplayGuard } from "../clones/e2ee-trust.js";
import { CredentialBroker } from "../credentials/credential-broker.js";
import { LocalCapabilityHost } from "../credentials/local-capability-host.js";
import { handleRemoteComputerTunnelReq, type ComputerProxyController } from "../credentials/proxy-local-computer.js";
import { createMailRoutes, EmailOutboundRateLimiter } from "../credentials/proxy-local-mail.js";
import { matchProxyRoute } from "../credentials/route-policy.js";
import { registerDaemonWsHandlers } from "../daemon/daemon-ws-handlers.js";
import { WakeCooldownController } from "../daemon/wake-cooldown.js";
import { GmailConnector } from "../im/email/gmail-connector.js";
import { GmailImapClient } from "../im/email/imap-client.js";
import { GmailSmtpClient } from "../im/email/smtp-client.js";
import { WeChatIlinkAdapter } from "../im/wechat-ilink-adapter.js";
import { runWeChatQrLogin } from "../im/wechat-ilink-auth.js";
import { runWeChatPollLoop } from "../im/wechat-ilink-polling.js";
import { WeChatMessageDedup, wechatStateFilePath } from "../im/wechat-ilink-state.js";
import { PiiError } from "../pii/evaluator.js";
import { WS_CONTROL_COMMAND_CONSUMED } from "../server/ws-control-channel.js";
import { LocalTriggerManager } from "../triggers/manager.js";
import type { DaemonOpEvent } from "./op-telemetry-buffer.js";

const cleanupDirs: string[] = [];
function makeTmp(prefix = "alook-subsys-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function assertAllValid0Pii(events: readonly DaemonOpEvent[]): void {
  expect(events.length).toBeGreaterThan(0);
  for (const ev of events) {
    const parsed = parseAnalyticsEvent({ ...ev, clientType: "daemon", platform: "macos" });
    expect(parsed, `invalid analytics event: ${JSON.stringify(ev)}`).not.toBeNull();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  while (cleanupDirs.length > 0) {
    const d = cleanupDirs.pop()!;
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe("daemon subsystem anomaly telemetry (triggers, IM, remote CUA, cooldown, OAuth)", () => {
  it("P2-1 & P2-2 & P1-4: emits trigger, Gmail, WeChat poll/outbound, local mail, and IM sync telemetry", async () => {
    const dir = makeTmp("alook-im-trig-");
    const events: DaemonOpEvent[] = [];

    // P2-1: LocalTriggerManager wake_deliver_failed, silent ok tick, script_error, paused_failures
    let wakeShouldFail = true;
    const triggers = new LocalTriggerManager({
      stateRootDir: path.join(dir, "triggers"),
      workdirFor: () => dir,
      deliverWake: async () => !wakeShouldFail,
      maxConsecutiveFailures: 2,
      scheduleDelayMsForTest: () => 600_000,
      onOpTelemetry: (e) => events.push(e),
    });
    const t = triggers.add("bot_t", {
      name: "t1",
      intervalSec: 60,
      source: 'export default function () { return { fire: true, prompt: "ping" }; }',
      start: true,
    });
    await triggers.runScheduledTick("bot_t", t.id, undefined, { oneShot: true });
    expect(events).toContainEqual(expect.objectContaining({
      name: "daemon.local_trigger",
      surface: "scheduler",
      target: "tick",
      outcome: "error",
      errorCode: "wake_deliver_failed",
    }));
    const countBeforeOk = events.length;
    wakeShouldFail = false;
    await triggers.runScheduledTick("bot_t", t.id, undefined, { oneShot: true });
    expect(events).toHaveLength(countBeforeOk);

    const tErr = triggers.add("bot_t", {
      name: "t_err",
      intervalSec: 60,
      source: 'export default function () { throw new Error("boom"); }',
      start: true,
    });
    await triggers.runScheduledTick("bot_t", tErr.id);
    await triggers.runScheduledTick("bot_t", tErr.id);
    expect(events.filter((e) => e.name === "daemon.local_trigger").map((e) => e.errorCode)).toEqual(
      expect.arrayContaining(["wake_deliver_failed", "script_error", "paused_failures"]),
    );
    await triggers.stopAll();

    // P2-2: GmailConnector connect/SMTP/send/poll errors (single clean spy on GmailImapClient.prototype.connect)
    const gmail = new GmailConnector(
      path.join(dir, "im"),
      {
        triggerId: "tr_g1", botId: "bot_g", provider: "gmail", name: "Gmail",
        enabled: true, accessPolicy: "allowlist", allowedSenders: [], instruction: "",
      },
      {
        onInboundEmail: async () => {},
        onBlockedEmail: async () => {},
        disableBackgroundLoop: true,
        imapTestTransport: {
          connect: async () => {
            throw Object.assign(new Error("535 Invalid credentials"), { code: "invalid_credentials" });
          },
        } as never,
        onOpTelemetry: (e) => events.push(e),
      },
    );
    expect((await gmail.connectWithAppPassword("user@gmail.com", "bad-pass")).ok).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({
      name: "daemon.im", surface: "gmail", target: "connect", outcome: "error", errorCode: "auth_failed",
    }));

    vi.spyOn(GmailImapClient.prototype, "connect")
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("IMAP poll reset"));
    vi.spyOn(GmailImapClient.prototype, "login").mockResolvedValueOnce(undefined);
    vi.spyOn(GmailImapClient.prototype, "selectMailbox")
      .mockResolvedValueOnce({ uidValidity: 1, uidNext: 1 } as never);
    vi.spyOn(GmailImapClient.prototype, "logout").mockResolvedValue(undefined);
    vi.spyOn(GmailSmtpClient.prototype, "verifyCredentials")
      .mockRejectedValueOnce(new Error("550 SMTP rejected"));
    vi.spyOn(GmailSmtpClient.prototype, "sendMessage")
      .mockRejectedValueOnce(new Error("550 relay denied"));
    const gmailSmtpFail = new GmailConnector(
      path.join(dir, "im2"),
      {
        triggerId: "tr_g2", botId: "bot_g", provider: "gmail", name: "Gmail",
        enabled: true, accessPolicy: "allowlist", allowedSenders: [], instruction: "",
      },
      {
        onInboundEmail: async () => {},
        onBlockedEmail: async () => {},
        disableBackgroundLoop: true,
        onOpTelemetry: (e) => events.push(e),
      },
    );
    expect((await gmailSmtpFail.connectWithAppPassword("user@gmail.com", "abcdefghijklmnop")).ok).toBe(false);
    gmailSmtpFail.store.saveCredentials("user@gmail.com", "abcdefghijklmnop");
    await expect(gmailSmtpFail.sendDirect({
      to: ["a@example.com"], cc: [], bcc: [], subject: "hi", text: "body",
    })).rejects.toThrow("550 relay denied");
    await expect(gmailSmtpFail.pollOnce()).rejects.toThrow("IMAP poll reset");
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "daemon.im", surface: "gmail", target: "connect", errorCode: "smtp_rejected" }),
      expect.objectContaining({ name: "daemon.im", surface: "gmail", target: "send", errorCode: "smtp_rejected" }),
      expect.objectContaining({ name: "daemon.im", surface: "gmail", target: "poll", errorCode: "imap_error" }),
    ]));

    // P2-2: WeChat QR connect & poll (rate_limited, api_error, network_error, auth_failed)
    const wxConfig = {
      triggerId: "tr_w1", botId: "bot_w", provider: "wechat" as const, name: "WeChat",
      enabled: true, accessPolicy: "allowlist" as const, allowedSenders: [], instruction: "",
    };
    const qrBase = {
      getConfig: () => wxConfig,
      state: {
        version: 1 as const, accountId: null, ownerUserId: null, token: null,
        baseUrl: "https://ilinkai.weixin.qq.com", cursor: "", replyRefs: {},
      },
      isStopped: () => false,
      qrPollIntervalMs: 10,
      logger: null,
      onStatus: () => {},
      saveState: () => {},
      onConfirmed: () => {},
      onOpTelemetry: (e: DaemonOpEvent) => events.push(e),
    };
    await runWeChatQrLogin({
      ...qrBase,
      fetchImpl: (async () => {
        throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
      }) as typeof fetch,
    }, "req_qr1", new AbortController().signal);
    await runWeChatQrLogin({
      ...qrBase,
      fetchImpl: (async () => new Response(JSON.stringify({ errmsg: "denied" }), { status: 403 })) as typeof fetch,
    }, "req_qr2", new AbortController().signal);

    const pollCases: Array<() => Promise<Response>> = [
      async () => new Response(JSON.stringify({ errcode: -2 }), { status: 200 }),
      async () => new Response(JSON.stringify({ ret: -999, errmsg: "bad" }), { status: 200 }),
      async () => { throw Object.assign(new Error("socket reset"), { code: "ECONNRESET" }); },
      async () => new Response(JSON.stringify({ errcode: -14 }), { status: 200 }),
    ];
    for (const responder of pollCases) {
      const pollAbort = new AbortController();
      await runWeChatPollLoop({
        getConfig: () => wxConfig,
        state: {
          version: 1, accountId: "wx_1", ownerUserId: null, token: "tok",
          baseUrl: "https://ilinkai.weixin.qq.com", cursor: "", replyRefs: {},
        },
        isStopped: () => false,
        fetchImpl: responder as typeof fetch,
        defaultPollTimeoutMs: 100,
        inboundRetryDelayMs: 10,
        cdnBaseUrl: "https://novac2c.cdn.weixin.qq.com/c2c",
        getMediaDir: () => dir,
        dedup: new WeChatMessageDedup(),
        logger: null,
        callbacks: { onInboundMessage: async () => {}, onBlockedMessage: async () => {} },
        saveState: () => {},
        onSessionExpired: () => { pollAbort.abort(); },
        onOpTelemetry: (e) => {
          events.push(e);
          pollAbort.abort();
        },
      }, pollAbort.signal);
    }

    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "daemon.im", surface: "wechat", target: "connect", errorCode: "network_error" }),
      expect.objectContaining({ name: "daemon.im", surface: "wechat", target: "connect", errorCode: "auth_failed" }),
      expect.objectContaining({ name: "daemon.im", surface: "wechat", target: "poll", errorCode: "rate_limited" }),
      expect.objectContaining({ name: "daemon.im", surface: "wechat", target: "poll", errorCode: "api_error" }),
      expect.objectContaining({ name: "daemon.im", surface: "wechat", target: "poll", errorCode: "network_error" }),
      expect.objectContaining({ name: "daemon.im", surface: "wechat", target: "poll", errorCode: "auth_failed" }),
    ]));

    // P1-4: WeChat outbound send telemetry via WeChatIlinkAdapter.sendMessage
    const sendCases: Array<[string, () => Promise<Response>, string]> = [
      ["rate_limited", async () => new Response(JSON.stringify({ errcode: -2, errmsg: "slow down" }), { status: 200 }),
        "rate_limited"],
      ["http_5xx", async () => new Response("bad gateway", { status: 502 }), "http_5xx"],
      ["api_error", async () => new Response(JSON.stringify({ ret: -999, errmsg: "fail" }), { status: 200 }),
        "api_error"],
      ["network_throw", async () => { throw Object.assign(new Error("reset"), { code: "ECONNRESET" }); },
        "network_error"],
      ["session_expired", async () => new Response(JSON.stringify({ errcode: -14 }), { status: 200 }), "auth_failed"],
      ["stale_session", async () => new Response(JSON.stringify({ errcode: -2, errmsg: "prepare failed" }),
        { status: 200 }), "api_error"],
    ];
    for (const [label, responder, expectedCode] of sendCases) {
      const adapterDir = path.join(dir, `wx-out-${label}`);
      const stateFile = wechatStateFilePath(adapterDir, wxConfig.botId, "tr_w_out");
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      fs.writeFileSync(stateFile, JSON.stringify({
        version: 1,
        accountId: "wx_bot",
        ownerUserId: "peer_1",
        token: "tok_live",
        baseUrl: "https://ilinkai.weixin.qq.com",
        cursor: "",
        replyRefs: { ref_1: { peerUserId: "peer_1", contextToken: "", updatedAtMs: Date.now() } },
      }));
      const outEvents: DaemonOpEvent[] = [];
      const adapter = new WeChatIlinkAdapter(
        adapterDir,
        { ...wxConfig, triggerId: "tr_w_out", allowedSenders: ["peer_1"] },
        {
          onStatus: () => {},
          onInboundMessage: async () => {},
          onBlockedMessage: async () => {},
          fetchImpl: responder as typeof fetch,
          onOpTelemetry: (e) => {
            outEvents.push(e);
            events.push(e);
          },
        },
      );
      const res = await adapter.sendMessage("ref_1", "hello");
      expect(res.ok).toBe(false);
      expect(outEvents).toContainEqual(expect.objectContaining({
        name: "daemon.im", surface: "wechat", target: "send", outcome: "error", errorCode: expectedCode,
      }));
      adapter.stop();
    }

    // Local mail proxy 502 + POST /drafts malformed JSON negative test
    const makeFakeRes = () =>
      Object.assign(new EventEmitter(), {
        destroyed: false,
        writableEnded: false,
        headersSent: false,
        writeHead: vi.fn(),
        end: vi.fn(),
      }) as unknown as http.ServerResponse;
    const mailBroker = new CredentialBroker({
      upstreamBaseUrl: "https://alook.ai",
      voucherDir: path.join(dir, "vouchers"),
    });
    const mailReg = mailBroker.mint("bot_g", "l_g", ["read", "send"], "rk");
    const mailHost = new LocalCapabilityHost({
      broker: mailBroker,
      onOpTelemetry: (e) => events.push(e),
    }).register(...createMailRoutes({
      imConnectorManager: {
        resolveGmailConnector: () => ({
          triggerConfig: { enabled: true },
          listMessages: async () => { throw new Error("IMAP read error"); },
        }),
      } as never,
      rateLimiter: new EmailOutboundRateLimiter(),
    }));
    const mailMsgPath = `${LOCAL_MAIL_PATH}/messages`;
    await mailHost.handleLocalOnly({
      req: { headers: { authorization: `Bearer ${mailReg.voucher}` } } as http.IncomingMessage,
      res: makeFakeRes(),
      method: "GET",
      pathname: mailMsgPath,
      requestUrl: new URL(`http://127.0.0.1${mailMsgPath}`),
      matched: matchProxyRoute("GET", mailMsgPath, mailMsgPath)!,
    });
    expect(events).toContainEqual(expect.objectContaining({
      name: "daemon.im", surface: "gmail", target: "poll", outcome: "error", errorCode: "imap_error",
    }));

    const beforeDraftEvents = events.length;
    const badDraftReq = Object.assign(new EventEmitter(), {
      headers: { authorization: `Bearer ${mailReg.voucher}` },
    }) as unknown as http.IncomingMessage;
    const mailDraftHost = new LocalCapabilityHost({
      broker: mailBroker,
      onOpTelemetry: (e) => events.push(e),
    }).register(...createMailRoutes({
      imConnectorManager: { resolveGmailConnector: () => null } as never,
      rateLimiter: new EmailOutboundRateLimiter(),
    }));
    const mailDraftPath = `${LOCAL_MAIL_PATH}/drafts`;
    const draftPromise = mailDraftHost.handleLocalOnly({
      req: badDraftReq,
      res: makeFakeRes(),
      method: "POST",
      pathname: mailDraftPath,
      requestUrl: new URL(`http://127.0.0.1${mailDraftPath}`),
      matched: matchProxyRoute("POST", mailDraftPath, mailDraftPath)!,
    });
    badDraftReq.emit("data", Buffer.from("{bad-json"));
    badDraftReq.emit("end");
    await draftPromise;
    expect(events.slice(beforeDraftEvents).filter((e) => e.name === "daemon.im")).toHaveLength(0);

    // IM trigger sync 503 + daemon-ws-handlers remote CUA onPiiError wiring
    const wsOpenHooks: Array<() => void> = [];
    const wsCmdListeners: Array<(cmd: unknown) => unknown> = [];
    const recordPiiTelemetry = vi.fn();
    const wsTargetKey = loadOrCreateMachineE2eeKey();
    const wsSourceKey = loadOrCreateMachineE2eeKey();
    const wsPinStore = new PeerKeyPinStore();
    wsPinStore.pin("bot_ws_cua", "cm_src_ws", wsSourceKey.pubKeyB64Url, true);
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("err", { status: 503 }));
    const stopCtrl = new AbortController();
    registerDaemonWsHandlers({
      opts: { serverUrl: "http://127.0.0.1:1", machineKey: "cmk_1" } as never,
      channel: {
        onOpen: (cb: () => void) => wsOpenHooks.push(cb),
        onClose: () => {},
        onCommand: (cb: (cmd: unknown) => unknown) => wsCmdListeners.push(cb),
        onWakeDesiredAdvance: () => {},
        reportImStatus: () => {},
        reportMachineTunnelRes: vi.fn(),
      } as never,
      imConnectorManager: { syncTriggers: () => {}, handleCommand: async () => {} } as never,
      runtimeUpdater: {} as never,
      localPiiStore: {
        hasConfiguredPipeline: () => false,
        filterWithResult: async () => { throw new PiiError("PII_PLUGIN_TIMEOUT", "plug_ws"); },
        local: async () => ({ status: "ok" as const }),
      } as never,
      localTriggers: triggers,
      selfSleepScheduler: {} as never,
      inboxAckBeacons: {} as never,
      selfMachineId: "cm_1",
      e2eeKey: wsTargetKey,
      peerKeyPinStore: wsPinStore,
      replayGuard: new TunnelReplayGuard(),
      onOpTelemetry: (e) => events.push(e),
      recordPiiTelemetry,
      computerController: {
        execute: async () => ({ status: 200, body: { success: { text: "pii-secret" } } }),
        dispose: async () => {},
      } as never,
      botSync: { hasBot: () => false, isAllowedRemoteBot: () => true } as never,
      recovery: {
        restoreLocalWork: async () => {},
        resyncPendingDiagnostics: async () => {},
        bumpServerWakeEpoch: () => {},
      } as never,
      stopSignal: stopCtrl.signal,
      log: { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } } as never,
      isStopping: () => false,
      getFollowWatchdog: () => null,
      getLivenessReminder: () => null,
      getManager: () => null,
      getLocalClones: () => null,
      onBotStopped: () => {},
      onBotRemoved: () => {},
      invalidateAgentUnreadBoundary: () => {},
      refreshMachineQuotas: () => {},
      imTriggerSyncRetryDelaysMs: [],
    });
    wsOpenHooks.forEach((cb) => cb());
    await vi.waitFor(() => {
      expect(events.some((e) => e.surface === "im_sync" && e.errorCode === "http_5xx")).toBe(true);
    });
    const wsEnv = sealTunnelReq(wsSourceKey, wsTargetKey.pubKeyB64Url, {
      requestId: "req_ws_pii", agentId: "bot_ws_cua", src: "cm_src_ws", dst: "cm_1", kind: "rpc",
    }, { kind: "computer", payload: { op: "execute", code: "return 'secret';" } }).envelope;
    for (const fn of wsCmdListeners) {
      if (fn({
        type: "machine:tunnel_req", requestId: "req_ws_pii", kind: "rpc",
        agentId: "bot_ws_cua", sourceMachineId: "cm_src_ws",
        sourcePubKey: wsSourceKey.pubKeyB64Url, envelope: wsEnv,
      }) === WS_CONTROL_COMMAND_CONSUMED) break;
    }
    await vi.waitFor(() => expect(recordPiiTelemetry).toHaveBeenCalledWith({
      outcome: "timeout", code: "PII_PLUGIN_TIMEOUT",
    }));
    stopCtrl.abort();
    assertAllValid0Pii(events);
  });

  it("P2-3: emits telemetry for remote CUA + onPiiError, wake cooldown, and OAuth login", async () => {
    const dir = makeTmp("alook-cua-cd-");
    const events: DaemonOpEvent[] = [];
    const targetKey = loadOrCreateMachineE2eeKey();
    const sourceKey = loadOrCreateMachineE2eeKey();
    const pinStore = new PeerKeyPinStore();
    pinStore.pin("bot_cua", "cm_src", sourceKey.pubKeyB64Url, true);
    const replayGuard = new TunnelReplayGuard();
    const controller: ComputerProxyController = {
      isInitialized: () => true,
      execute: async () => { throw Object.assign(new Error("denied"), { code: "permission_denied" }); },
      dispose: async () => {},
    };
    const sealRpc = (requestId: string, payload: Record<string, unknown>) =>
      sealTunnelReq(sourceKey, targetKey.pubKeyB64Url, {
        requestId, agentId: "bot_cua", src: "cm_src", dst: "cm_tgt", kind: "rpc",
      }, payload).envelope;
    const baseDeps = {
      selfMachineId: "cm_tgt",
      e2eeKey: targetKey,
      peerKeyPinStore: pinStore,
      replayGuard,
      computerController: controller,
      hasLocalBot: () => false,
      isAllowedRemoteBot: () => true,
      onOpTelemetry: (e: DaemonOpEvent) => events.push(e),
    };

    const runEnv = sealRpc("req_1", {
      kind: "computer", allowMutations: false, payload: { op: "run", params: { code: "return await c.status();" } },
    });
    expect((await handleRemoteComputerTunnelReq({
      type: "machine:tunnel_req", requestId: "req_1", kind: "rpc", agentId: "bot_cua",
      sourceMachineId: "cm_src", sourcePubKey: sourceKey.pubKeyB64Url, envelope: runEnv,
    }, baseDeps)).status).toBe(200);
    expect((await handleRemoteComputerTunnelReq({
      type: "machine:tunnel_req", requestId: "req_self", kind: "rpc", agentId: "bot_cua",
      sourceMachineId: "cm_tgt", sourcePubKey: sourceKey.pubKeyB64Url, envelope: runEnv,
    }, baseDeps)).status).toBe(400);

    // Remote file_pull error-body PII scrub + early pull/push validation + computer response PII catch
    const onPiiError = vi.fn();
    let piiCalls = 0;
    const transferMeta = {
      transferId: `tr_${"a".repeat(32)}`, uploadToken: "tok",
      keyBase64: crypto.randomBytes(32).toString("base64"),
      ivBase64: crypto.randomBytes(12).toString("base64"),
      maxBytes: 1024,
    };
    await handleRemoteComputerTunnelReq({
      type: "machine:tunnel_req", requestId: "req_2", kind: "rpc", agentId: "bot_cua",
      sourceMachineId: "cm_src", sourcePubKey: sourceKey.pubKeyB64Url,
      envelope: sealRpc("req_2", {
        kind: "file_pull", path: path.join(dir, "missing-secret.txt"), transfer: transferMeta,
      }),
    }, {
      ...baseDeps,
      serverBaseUrl: "https://alook.ai",
      piiProxy: {
        hasConfiguredPipeline: () => false,
        filterWithResult: async () => {
          piiCalls += 1;
          if (piiCalls >= 2) throw new PiiError("PII_PLUGIN_FAILED", "plug_1");
          return { blocked: false, triggeredFilters: [] };
        },
        local: async () => ({ status: "ok" as const }),
      } as never,
      onPiiError,
    });
    expect(onPiiError).toHaveBeenCalledTimes(1);

    await handleRemoteComputerTunnelReq({
      type: "machine:tunnel_req", requestId: "req_pull_bad", kind: "rpc", agentId: "bot_cua",
      sourceMachineId: "cm_src", sourcePubKey: sourceKey.pubKeyB64Url,
      envelope: sealRpc("req_pull_bad", { kind: "file_pull" }),
    }, baseDeps);
    await handleRemoteComputerTunnelReq({
      type: "machine:tunnel_req", requestId: "req_push_ro", kind: "rpc", agentId: "bot_cua",
      sourceMachineId: "cm_src", sourcePubKey: sourceKey.pubKeyB64Url,
      envelope: sealRpc("req_push_ro", { kind: "file_push", allowMutations: false }),
    }, baseDeps);

    const compPiiErr = vi.fn();
    await handleRemoteComputerTunnelReq({
      type: "machine:tunnel_req", requestId: "req_comp_pii", kind: "rpc", agentId: "bot_cua",
      sourceMachineId: "cm_src", sourcePubKey: sourceKey.pubKeyB64Url,
      envelope: sealRpc("req_comp_pii", { kind: "computer", payload: { op: "execute", code: "return 'secret';" } }),
    }, {
      ...baseDeps,
      piiProxy: {
        hasConfiguredPipeline: () => false,
        filterWithResult: async () => { throw new PiiError("PII_BLOCKED", "plug_2"); },
        local: async () => ({ status: "ok" as const }),
      } as never,
      onPiiError: compPiiErr,
    });
    expect(compPiiErr).toHaveBeenCalledTimes(1);

    await handleRemoteComputerTunnelReq({
      type: "machine:tunnel_req", requestId: "req_gate_rej", kind: "rpc", agentId: "bot_cua",
      sourceMachineId: "cm_src", sourcePubKey: sourceKey.pubKeyB64Url,
      envelope: sealRpc("req_gate_rej", { kind: "file_pull" }),
    }, { ...baseDeps, e2eeKey: undefined });

    // Primary PiiError on file_pull path scan + E2EE replay rejection (no double-counting on inner error)
    const directPiiErr = vi.fn();
    const pullPiiEnv = sealRpc("req_pull_pii_direct", {
      kind: "file_pull", path: path.join(dir, "secret.txt"), transfer: transferMeta,
    });
    const beforeDirectLen = events.length;
    await handleRemoteComputerTunnelReq({
      type: "machine:tunnel_req", requestId: "req_pull_pii_direct", kind: "rpc", agentId: "bot_cua",
      sourceMachineId: "cm_src", sourcePubKey: sourceKey.pubKeyB64Url, envelope: pullPiiEnv,
    }, {
      ...baseDeps,
      serverBaseUrl: "https://alook.ai",
      piiProxy: {
        hasConfiguredPipeline: () => false,
        filterWithResult: async () => { throw new PiiError("PII_BLOCKED", "plug_direct"); },
        local: async () => ({ status: "ok" as const }),
      } as never,
      onPiiError: directPiiErr,
    });
    expect(directPiiErr).toHaveBeenCalledTimes(1);
    expect(events.slice(beforeDirectLen)).toEqual([expect.objectContaining({
      name: "daemon.computer_exec", surface: "pull", target: "remote_tunnel", errorCode: "pii_blocked",
    })]);

    const replayRes = await handleRemoteComputerTunnelReq({
      type: "machine:tunnel_req", requestId: "req_pull_pii_direct", kind: "rpc", agentId: "bot_cua",
      sourceMachineId: "cm_src", sourcePubKey: sourceKey.pubKeyB64Url, envelope: pullPiiEnv,
    }, baseDeps);
    expect(replayRes.status).toBeGreaterThanOrEqual(400);
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "daemon.computer_exec", surface: "run", errorCode: "permission_denied" }),
      expect.objectContaining({ name: "daemon.computer_exec", surface: "run", errorCode: "self_machine_forbidden" }),
      expect.objectContaining({ name: "daemon.computer_exec", surface: "pull", errorCode: "invalid_argument" }),
      expect.objectContaining({ name: "daemon.computer_exec", surface: "push", errorCode: "permission_denied" }),
      expect.objectContaining({ name: "daemon.computer_exec", surface: "run", errorCode: "tunnel_unavailable" }),
      expect.objectContaining({ name: "daemon.computer_exec", surface: "run", errorCode: "e2ee_replay_detected" }),
    ]));

    // WakeCooldownController preserves specific enoent code on spawn_failure
    const cooldown = new WakeCooldownController({
      resolveScope: () => ({ backendId: "claude", accountId: null, hasCustomEndpoint: false }),
      onOpTelemetry: (e) => events.push(e),
    });
    cooldown.observeRuntimeError({
      agentId: "bot_cd", backendId: "claude", code: "rate_limited", message: "429 too many requests",
    });
    cooldown.observeRuntimeError({
      agentId: "bot_cd2", backendId: "codex-cli", code: "enoent", errno: "ENOENT", message: "spawn ENOENT",
    });
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "daemon.wake_cooldown", surface: "claude", errorCode: "rate_limit" }),
      expect.objectContaining({ name: "daemon.wake_cooldown", surface: "codex-cli", errorCode: "enoent" }),
    ]));

    // AccountLoginManager sync start failure and async CLI OAuth failure
    const store = new AccountStore({ accountsDir: path.join(dir, "accounts"), hostHomeDir: dir });
    const missingCliMgr = new AccountLoginManager({
      store, hostHomeDir: dir, resolveCommand: () => undefined, onOpTelemetry: (e) => events.push(e),
    });
    expect((await missingCliMgr.startLogin("claude")).ok).toBe(false);
    const fakeChild = Object.assign(new EventEmitter(), {
      pid: 99999,
      stdin: { write: () => {}, end: () => {} },
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: () => true,
    });
    const loginMgr = new AccountLoginManager({
      store,
      hostHomeDir: dir,
      resolveCommand: () => "claude",
      spawn: () => fakeChild as never,
      terminateProcess: async () => {},
      onOpTelemetry: (e) => events.push(e),
    });
    expect((await loginMgr.startLogin("claude")).ok).toBe(true);
    fakeChild.stderr.emit("data", Buffer.from("network ECONNRESET"));
    fakeChild.emit("close", 1);
    await vi.waitFor(() => expect(events.some((e) => e.errorCode === "login_network_error")).toBe(true));
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "daemon.account_login", surface: "claude", errorCode: "login_start_failed" }),
      expect.objectContaining({ name: "daemon.account_login", surface: "claude", errorCode: "login_network_error" }),
    ]));
    assertAllValid0Pii(events);
  });
});
