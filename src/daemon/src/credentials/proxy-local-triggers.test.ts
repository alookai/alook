import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CredentialBroker, type InternalRegistration } from "./credential-broker.js";
import { startCredentialProxy } from "./credential-proxy.js";
import {
  LOCAL_CLONES_PATH,
  LOCAL_COMPUTER_PATH,
  LOCAL_MAIL_PATH,
  LOCAL_MEMORY_COMMIT_PATH,
  LOCAL_PII_PATH,
  LOCAL_TRIGGERS_PATH,
} from "./local-paths.js";
import { EmailOutboundRateLimiter } from "./proxy-local-mail.js";
import { handleLocalOnlyRoute, tryHandleLocalFirstRoute } from "./proxy-local-routes.js";
import { handleLocalTriggersRoute } from "./proxy-local-triggers.js";
import { PullSendAlignmentGuard } from "./pull-send-alignment-guard.js";
import { matchProxyRoute, type MatchedProxyRoute } from "./route-policy.js";
import { LocalTriggerManager } from "../triggers/manager.js";

const NOOP_SRC = "export default () => null;";
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function setupProxy(
  withTriggers = true,
  managerOverrides?: Partial<ConstructorParameters<typeof LocalTriggerManager>[0]>,
) {
  const dir = mkdtempSync(join(tmpdir(), "alook-lt-proxy-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1", voucherDir: join(dir, "vouchers") });
  const wakes: Array<{ agentId: string; id: string; text: string }> = [];
  const localTriggers = withTriggers
    ? new LocalTriggerManager({
        stateRootDir: join(dir, "state"),
        workdirFor: (agentId) => join(dir, "work", agentId),
        deliverWake: (agentId, msg) => {
          wakes.push({ agentId, id: msg.id, text: msg.text });
          return true;
        },
        ...managerOverrides,
      })
    : undefined;
  if (localTriggers) cleanups.push(() => localTriggers.stopAll());
  const proxy = await startCredentialProxy(broker, { localServices: localTriggers ? { localTriggers } : {} });
  cleanups.push(() => proxy.close());
  const botA = broker.mint("bot_a", "launch_a", ["read", "send"], "rk_a");
  const botB = broker.mint("bot_b", "launch_b", ["read", "send"], "rk_b");
  const cloneA = broker.mintClone("bot_a", "bot_a_1001", "rk_a", ["read", "send"]);
  return { dir, proxy, botA, botB, cloneA, wakes, localTriggers };
}

async function reqJson(
  url: string, voucher: string, method: string, body?: unknown,
): Promise<{ status: number; body: any }> {
  const res = await fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${voucher}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json() };
}

describe("CredentialProxy local triggers routes", () => {
  it("handles full CRUD, start/stop, test, draft test, and per-bot isolation", async () => {
    const { proxy, botA, botB, wakes } = await setupProxy(true);
    const base = `${proxy.url}${LOCAL_TRIGGERS_PATH}`;

    expect(await reqJson(base, botA.voucher, "GET")).toEqual({ status: 200, body: { triggers: [] } });

    const tooFast = await reqJson(base, botA.voucher, "POST", { name: "bad", intervalSec: 30, source: NOOP_SRC });
    expect(tooFast.status).toBe(400);
    expect(tooFast.body.code).toBe("invalid_argument");
    expect((await reqJson(base, botA.voucher, "POST", "{not-json")).status).toBe(400);

    const added = await reqJson(base, botA.voucher, "POST", {
      name: "repo-check", description: "Checks repo", intervalSec: 60,
      source: 'export default () => ({ fire: true, prompt: "ping", state: { ok: true } });',
    });
    expect(added.status).toBe(201);
    const id = added.body.trigger.id as string;
    expect(id).toMatch(/^lt_/);
    expect(added.body.trigger.running).toBe(false);

    // Bot B cannot see or mutate Bot A's trigger
    expect((await reqJson(`${base}/${id}`, botB.voucher, "GET")).status).toBe(404);
    expect((await reqJson(`${base}/${id}/start`, botB.voucher, "POST", {})).status).toBe(404);
    expect((await reqJson(`${base}/${id}`, botB.voucher, "DELETE")).status).toBe(404);

    const detail = await reqJson(`${base}/${id}?source=1`, botA.voucher, "GET");
    expect(detail.status).toBe(200);
    expect(detail.body.trigger.source).toContain("ping");

    const updated = await reqJson(`${base}/${id}`, botA.voucher, "PATCH", {
      name: "repo-check-v2", intervalSec: 120, resetState: true,
    });
    expect(updated.status).toBe(200);
    expect(updated.body.trigger).toMatchObject({ name: "repo-check-v2", intervalSec: 120 });

    const tested = await reqJson(`${base}/${id}/test`, botA.voucher, "POST", { deliver: true, commitState: true });
    expect(tested.status).toBe(200);
    expect(tested.body).toMatchObject({ ok: true, delivered: true, stateCommitted: true });
    expect(wakes).toHaveLength(1);

    const draft = await reqJson(`${base}/test`, botA.voucher, "POST", {
      name: "draft", source: 'export default () => ({ fire: false, summary: "quiet" });',
    });
    expect(draft.status).toBe(200);
    expect(draft.body).toMatchObject({ ok: true, summary: "quiet" });

    expect((await reqJson(`${base}/${id}/start`, botA.voucher, "POST", { immediate: true })).body.trigger.running)
      .toBe(true);
    expect((await reqJson(`${base}/${id}/stop`, botA.voucher, "POST")).body.trigger.running).toBe(false);
    expect(await reqJson(`${base}/${id}`, botA.voucher, "DELETE")).toEqual({
      status: 200, body: { deleted: true, id },
    });
  });

  it("blocks local clones with 403 main_only_denied across all trigger endpoints", async () => {
    const { proxy, cloneA } = await setupProxy(true);
    const base = `${proxy.url}${LOCAL_TRIGGERS_PATH}`;

    for (const [method, path, body] of [
      ["GET", base, undefined],
      ["POST", base, { name: "x", intervalSec: 60, source: NOOP_SRC }],
      ["POST", `${base}/test`, { source: NOOP_SRC }],
      ["GET", `${base}/lt_123456`, undefined],
      ["PATCH", `${base}/lt_123456`, { name: "y" }],
      ["POST", `${base}/lt_123456/start`, {}],
      ["POST", `${base}/lt_123456/stop`, undefined],
      ["POST", `${base}/lt_123456/test`, {}],
      ["DELETE", `${base}/lt_123456`, undefined],
    ] as const) {
      const res = await reqJson(path, cloneA.voucher, method, body);
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(res.body.code).toBe("main_only_denied");
    }
  });

  it("returns 503 when local triggers service is unavailable and 413 for oversized body", async () => {
    const { proxy: noSvcProxy, botA: botNoSvc } = await setupProxy(false);
    const res503 = await reqJson(`${noSvcProxy.url}${LOCAL_TRIGGERS_PATH}`, botNoSvc.voucher, "GET");
    expect(res503.status).toBe(503);
    expect(res503.body.code).toBe("trigger_unavailable");

    const { proxy, botA } = await setupProxy(true);
    const base = `${proxy.url}${LOCAL_TRIGGERS_PATH}`;
    const res413 = await reqJson(base, botA.voucher, "POST", {
      name: "huge", intervalSec: 60, source: "x".repeat(90 * 1024),
    });
    expect(res413.status).toBe(413);

    // Empty body, non-object JSON, and invalid field types -> 400
    const emptyBody = await fetch(base, { method: "POST", headers: { authorization: `Bearer ${botA.voucher}` } });
    expect(emptyBody.status).toBe(400);
    for (const badBody of [
      [1, 2],
      { name: "t", description: 123, intervalSec: 60, source: NOOP_SRC },
      { name: "t", intervalSec: 60, timeoutSec: "fast", source: NOOP_SRC },
      { name: "t", intervalSec: 60, start: "yes", source: NOOP_SRC },
    ]) {
      expect((await reqJson(base, botA.voucher, "POST", badBody)).status).toBe(400);
    }
  });

  it("handles unexpected 500 manager errors and aborted request bodies cleanly (P2-12)", async () => {
    const { proxy, botA, localTriggers } = await setupProxy(true);
    const origStatus = localTriggers!.status.bind(localTriggers!);
    localTriggers!.status = () => {
      throw new Error("disk-io-boom");
    };
    try {
      const res500 = await reqJson(`${proxy.url}${LOCAL_TRIGGERS_PATH}`, botA.voucher, "GET");
      expect(res500.status).toBe(500);
      expect(res500.body.code).toBe("trigger_unavailable");
      expect(res500.body.error).toContain("disk-io-boom");
    } finally {
      localTriggers!.status = origStatus;
    }

    const targetUrl = new URL(`${proxy.url}${LOCAL_TRIGGERS_PATH}`);
    await new Promise<void>((resolve) => {
      const req = httpRequest(
        {
          hostname: targetUrl.hostname, port: targetUrl.port, path: targetUrl.pathname, method: "POST",
          headers: {
            authorization: `Bearer ${botA.voucher}`, "content-length": "500", "content-type": "application/json",
          },
        },
        () => resolve(),
      );
      req.on("error", () => resolve());
      req.write('{"partial":');
      setTimeout(() => {
        req.destroy();
        resolve();
      }, 30);
    });
    expect((await reqJson(`${proxy.url}${LOCAL_TRIGGERS_PATH}`, botA.voucher, "GET")).status).toBe(200);
  });

  it("cancels in-flight test child when HTTP client disconnects mid-request (P2-1)", async () => {
    const { dir, proxy, botA } = await setupProxy(true, { maxConcurrentRuns: 1 });
    const marker = join(dir, "started");
    const hangSrc = [
      'import { writeFileSync } from "node:fs";',
      "export default async () => {",
      `  writeFileSync(${JSON.stringify(marker)}, "1");`,
      "  await new Promise(() => {});",
      "};",
    ].join("\n");

    const url = new URL(`${proxy.url}${LOCAL_TRIGGERS_PATH}/test`);
    const payload = JSON.stringify({ source: hangSrc, timeoutSec: 30 });
    const req = httpRequest({
      hostname: url.hostname, port: url.port, path: url.pathname, method: "POST",
      headers: {
        authorization: `Bearer ${botA.voucher}`,
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(payload)),
      },
    });
    req.on("error", () => {});
    req.end(payload);

    const deadline = Date.now() + 5_000;
    while (!existsSync(marker) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    expect(existsSync(marker)).toBe(true);
    req.destroy();

    const t0 = Date.now();
    const quick = await reqJson(`${proxy.url}${LOCAL_TRIGGERS_PATH}/test`, botA.voucher, "POST", {
      source: 'export default () => ({ fire: false, summary: "slot-freed" });',
    });
    expect(quick.status).toBe(200);
    expect(quick.body).toMatchObject({ ok: true, summary: "slot-freed" });
    expect(Date.now() - t0).toBeLessThan(8_000);

    // P2-2 & P2-3: skips writeJson when response is already destroyed/ended after test() or stop() resolves
    for (const [routeId, method, path, body] of [
      ["local.triggers.testDraft", "POST", `${LOCAL_TRIGGERS_PATH}/test`, JSON.stringify({ source: NOOP_SRC })],
      ["local.triggers.stop", "POST", `${LOCAL_TRIGGERS_PATH}/lt_123456/stop`, ""],
    ] as const) {
      const fakeReq = Object.assign(Readable.from(body ? [Buffer.from(body)] : []), {
        method, url: path, headers: {},
      });
      const writeHead = vi.fn();
      const end = vi.fn();
      const fakeRes = Object.assign(new EventEmitter(), { destroyed: false, writableEnded: false, writeHead, end });
      const fakeManager = {
        test: async () => {
          fakeRes.destroyed = true;
          return { ok: true, fire: false };
        },
        stop: async () => {
          fakeRes.destroyed = true;
          return { id: "lt_123456", running: false };
        },
      } as unknown as LocalTriggerManager;
      await handleLocalTriggersRoute({
        req: fakeReq as unknown as IncomingMessage,
        res: fakeRes as unknown as ServerResponse,
        requestUrl: new URL(`http://127.0.0.1${path}`),
        matched: { spec: { id: routeId }, params: { id: "lt_123456" } } as unknown as MatchedProxyRoute,
        reg: { agentId: "bot_disc" } as unknown as InternalRegistration,
        localTriggers: fakeManager,
      });
      expect(writeHead).not.toHaveBeenCalled();
      expect(end).not.toHaveBeenCalled();
    }
  });

  it(
    "P1-4 & P1-B: assertLocalWriteAlive fences local.triggers, pii, clones, mail (incl. post-PII), and computer",
    async () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-lt-p14-"));
    const localTriggers = new LocalTriggerManager({
      stateRootDir: dir,
      workdirFor: (agentId) => join(dir, "bots", agentId),
      deliverWake: async () => false,
    });
    try {
      const makePausedReq = (method: string, url: string, payload: string, authHeader: string) => {
        const chunks = [Buffer.from(payload)];
        let releaseBody!: () => void;
        const gate = new Promise<void>((resolve) => { releaseBody = resolve; });
        const stream = new Readable({
          async read() {
            await gate;
            if (chunks.length > 0) this.push(chunks.shift()!);
            else this.push(null);
          },
        });
        return {
          req: Object.assign(stream, {
            method,
            url,
            headers: { authorization: authHeader, "content-type": "application/json" },
          }),
          releaseBody,
        };
      };
      const makeCapturedRes = () => {
        let status = 0;
        let raw = "";
        const res = Object.assign(new EventEmitter(), {
          destroyed: false,
          writableEnded: false,
          headersSent: false,
          writeHead: vi.fn((code: number) => {
            status = code;
            res.headersSent = true;
            return res;
          }),
          end: vi.fn((chunk?: string) => {
            if (chunk) raw += chunk;
            res.writableEnded = true;
          }),
        });
        return { res, getStatus: () => status, getBody: () => JSON.parse(raw) as Record<string, unknown> };
      };
      const runRoute = (opts: {
        method: string;
        pathname: string;
        payload: string;
        agentId: string;
        broker: { check: ReturnType<typeof vi.fn>; upstreamBaseUrl?: string };
        botWriteFence?: {
          capture: (botId: string) => { botId: string; lifecycleEpoch: number };
          check: (
            token: { botId: string; lifecycleEpoch: number },
            opts?: { requireNotStopped?: boolean },
          ) => "ok" | "stopped" | "removed";
        };
        memoryCommit?: unknown;
        piiProxy?: unknown;
        clonesService?: unknown;
        imConnectorManager?: unknown;
        computerController?: unknown;
      }) => {
        const { req, releaseBody } = makePausedReq(opts.method, opts.pathname, opts.payload, "Bearer v_tok");
        const cap = makeCapturedRes();
        const matched = matchProxyRoute(opts.method, opts.pathname, opts.pathname)!;
        const done = handleLocalOnlyRoute({
          req: req as unknown as IncomingMessage,
          res: cap.res as unknown as ServerResponse,
          method: opts.method,
          requestUrl: new URL(`http://127.0.0.1${opts.pathname}`),
          matched,
          broker: opts.broker as unknown as CredentialBroker,
          memoryCommit: opts.memoryCommit as never,
          memoryCommitResetError: undefined,
          piiProxy: opts.piiProxy as never,
          clonesService: opts.clonesService as never,
          localTriggers,
          pullSendAlignmentGuard: new PullSendAlignmentGuard(),
          computerController: (
            opts.computerController ?? { execute: vi.fn(), dispose: vi.fn(), isInitialized: () => false }
          ) as never,
          imConnectorManager: opts.imConnectorManager as never,
          emailRateLimiter: new EmailOutboundRateLimiter(),
          botWriteFence: opts.botWriteFence,
        });
        return { done, releaseBody, cap };
      };
      const makeReg = (agentId: string) => ({
        agentId,
        launchId: "l_1",
        runnerKey: "rk_1",
        capabilities: new Set(["read", "send"]),
      }) as unknown as InternalRegistration;

      // 1. Voucher revoked mid-body-read on local.triggers.add -> 401, no disk dir or timer!
      let voucherLive = true;
      const broker1 = {
        upstreamBaseUrl: "http://127.0.0.1:1",
        check: vi.fn(() => voucherLive
          ? { ok: true as const, reg: makeReg("bot_revoked") }
          : { ok: false as const, status: 401, error: "voucher revoked", code: "voucher_revoked" }),
      };
      const trigPayload = JSON.stringify({ name: "leak", intervalSec: 60, source: NOOP_SRC, start: true });
      const r1 = runRoute({
        method: "POST",
        pathname: LOCAL_TRIGGERS_PATH,
        payload: trigPayload,
        agentId: "bot_revoked",
        broker: broker1,
      });
      await Promise.resolve();
      voucherLive = false;
      await localTriggers.purgeAgent("bot_revoked");
      r1.releaseBody();
      await r1.done;
      expect(r1.cap.getStatus()).toBe(401);
      expect(r1.cap.getBody().code).toBe("voucher_revoked");
      expect(existsSync(join(dir, "local-triggers", "bot_revoked"))).toBe(false);
      expect(localTriggers.activeTriggerCount()).toBe(0);

      // 2. botWriteFence trips mid-body-read across ALL mutating sibling local proxy routes -> 403 bot_inactive!
      let epoch = 0;
      const fence = {
        capture: (botId: string) => ({ botId, lifecycleEpoch: epoch }),
        check: (token: { botId: string; lifecycleEpoch: number }) => (
          token.lifecycleEpoch === epoch ? ("ok" as const) : ("stopped" as const)
        ),
      };
      const liveBroker = {
        upstreamBaseUrl: "http://127.0.0.1:1",
        check: vi.fn(() => ({ ok: true as const, reg: makeReg("bot_fenced") })),
      };
      const piiLocalSpy = vi.fn();
      const createCloneSpy = vi.fn();
      const sendCloneMsgSpy = vi.fn();
      const createDraftSpy = vi.fn();
      const sendDirectSpy = vi.fn();
      const computerExecSpy = vi.fn();

      const cases: Array<{ pathname: string; payload: string; extra: Record<string, unknown> }> = [
        { pathname: LOCAL_TRIGGERS_PATH, payload: trigPayload, extra: {} },
        {
          pathname: LOCAL_PII_PATH,
          payload: JSON.stringify({ action: "add", name: "x", kind: "regex", pattern: "foo" }),
          extra: { piiProxy: { local: piiLocalSpy } },
        },
        {
          pathname: LOCAL_CLONES_PATH,
          payload: JSON.stringify({ purpose: "leak" }),
          extra: { clonesService: { createClone: createCloneSpy, sendMessage: sendCloneMsgSpy } },
        },
        {
          pathname: `${LOCAL_CLONES_PATH}/messages`,
          payload: JSON.stringify({ channel: "/.local/clones", text: "hi" }),
          extra: { clonesService: { createClone: createCloneSpy, sendMessage: sendCloneMsgSpy } },
        },
        {
          pathname: `${LOCAL_MAIL_PATH}/drafts`,
          payload: JSON.stringify({ to: ["a@example.com"], subject: "s", text: "body" }),
          extra: {
            imConnectorManager: {
              resolveGmailConnector: () => ({
                triggerConfig: { enabled: true, triggerId: "t1" },
                getAccountEmail: () => "bot@example.com",
                resolveOutboundTarget: () => ({
                  ok: true,
                  target: { to: ["a@example.com"], cc: [], bcc: [], subject: "s" },
                }),
                createDraft: createDraftSpy,
              }),
            },
          },
        },
        {
          pathname: LOCAL_COMPUTER_PATH,
          payload: JSON.stringify({ op: "run", params: { code: "return 1" } }),
          extra: { computerController: { execute: computerExecSpy, dispose: vi.fn(), isInitialized: () => false } },
        },
      ];
      for (const c of cases) {
        const r = runRoute({
          method: "POST",
          pathname: c.pathname,
          payload: c.payload,
          agentId: "bot_fenced",
          broker: liveBroker,
          botWriteFence: fence,
          ...c.extra,
        });
        await Promise.resolve();
        epoch += 1;
        r.releaseBody();
        await r.done;
        expect(r.cap.getStatus()).toBe(403);
        expect(r.cap.getBody().code).toBe("bot_inactive");
      }
      expect(localTriggers.activeTriggerCount()).toBe(0);
      expect(piiLocalSpy).not.toHaveBeenCalled();
      expect(createCloneSpy).not.toHaveBeenCalled();
      expect(sendCloneMsgSpy).not.toHaveBeenCalled();
      expect(createDraftSpy).not.toHaveBeenCalled();
      expect(computerExecSpy).not.toHaveBeenCalled();

      // 3. POST /__alook/local/mail/send fenced AFTER await enforceEmailPii -> 403 bot_inactive, no sendDirect!
      let releasePii!: () => void;
      let piiGated = false;
      const mailSend = runRoute({
        method: "POST",
        pathname: `${LOCAL_MAIL_PATH}/send`,
        payload: JSON.stringify({ to: ["a@example.com"], subject: "s", text: "clean text" }),
        agentId: "bot_fenced",
        broker: liveBroker,
        botWriteFence: fence,
        piiProxy: {
          filterWithResult: vi.fn(async (_botId: string, text: string) => {
            if (!piiGated) {
              piiGated = true;
              await new Promise<void>((resolve) => { releasePii = resolve; });
            }
            return { text, blocked: false, triggeredFilters: [] };
          }),
          local: vi.fn(),
        },
        imConnectorManager: {
          resolveGmailConnector: () => ({
            triggerConfig: { enabled: true, triggerId: "t1" },
            getAccountEmail: () => "bot@example.com",
            resolveOutboundTarget: () => ({
              ok: true,
              target: { to: ["a@example.com"], cc: [], bcc: [], subject: "s" },
            }),
            canAutoSendTo: () => true,
            sendDirect: sendDirectSpy,
          }),
        },
      });
      await Promise.resolve();
      mailSend.releaseBody();
      await vi.waitFor(() => expect(releasePii).toBeTypeOf("function"));
      epoch += 1;
      releasePii();
      await mailSend.done;
      expect(mailSend.cap.getStatus()).toBe(403);
      expect(mailSend.cap.getBody().code).toBe("bot_inactive");
      expect(sendDirectSpy).not.toHaveBeenCalled();

      // 4. P2-2: local_first external-send routes (WeChat + email reply ref) fence on botWriteFence!
      const localExtSendSpy = vi.fn(async () => ({
        ok: true as const,
        response: {
          state: "sent" as const,
          externalRef: "ext_wx_1",
          platform: "wechat" as const,
          messageId: "m_wx_1",
        },
      }));
      const extMatched = matchProxyRoute(
        "POST",
        "/api/community/messages/external-send",
        "/api/community/messages/external-send",
      )!;
      const extToken1 = fence.capture("bot_fenced");
      epoch += 1;
      const extCap1 = makeCapturedRes();
      const handledWx = await tryHandleLocalFirstRoute({
        req: { headers: { authorization: "Bearer v_tok" } } as unknown as IncomingMessage,
        res: extCap1.res as unknown as ServerResponse,
        method: "POST",
        pathname: "/api/community/messages/external-send",
        requestUrl: new URL("http://127.0.0.1/api/community/messages/external-send"),
        matched: extMatched,
        reg: makeReg("bot_fenced"),
        broker: liveBroker as unknown as CredentialBroker,
        upstream: new URL("http://127.0.0.1:1"),
        upstreamClient: {} as never,
        upstreamAgent: {} as never,
        upstreamTimeoutMs: 5_000,
        selfMachineId: "cm_1",
        machineService: undefined,
        selfUploads: undefined,
        localExternalSend: localExtSendSpy,
        emailRateLimiter: new EmailOutboundRateLimiter(),
        botWriteFence: fence,
        writeFenceToken: extToken1,
        extFiltered: {
          body: Buffer.from("{}"),
          externalRef: "ext_wx_1",
          text: "hi wx",
          attachments: [],
        },
        emitProxyRequestObservation: vi.fn(),
      });
      expect(handledWx).toBe(true);
      expect(extCap1.getStatus()).toBe(403);
      expect(extCap1.getBody().code).toBe("bot_inactive");
      expect(localExtSendSpy).not.toHaveBeenCalled();

      // 4b. local_first email reply ref (ext_gm_*) fenced AFTER await enforceEmailPii -> 403, no sendDirect!
      const extToken2 = fence.capture("bot_fenced");
      let releaseExtPii!: () => void;
      let extPiiGated = false;
      const extCap2 = makeCapturedRes();
      const extMailDone = tryHandleLocalFirstRoute({
        req: { headers: { authorization: "Bearer v_tok" } } as unknown as IncomingMessage,
        res: extCap2.res as unknown as ServerResponse,
        method: "POST",
        pathname: "/api/community/messages/external-send",
        requestUrl: new URL("http://127.0.0.1/api/community/messages/external-send"),
        matched: extMatched,
        reg: makeReg("bot_fenced"),
        broker: liveBroker as unknown as CredentialBroker,
        upstream: new URL("http://127.0.0.1:1"),
        upstreamClient: {} as never,
        upstreamAgent: {} as never,
        upstreamTimeoutMs: 5_000,
        selfMachineId: "cm_1",
        machineService: undefined,
        selfUploads: undefined,
        piiProxy: {
          filterWithResult: vi.fn(async (_botId: string, text: string) => {
            if (!extPiiGated) {
              extPiiGated = true;
              await new Promise<void>((resolve) => { releaseExtPii = resolve; });
            }
            return { text, blocked: false, triggeredFilters: [] };
          }),
          local: vi.fn(),
        },
        localExternalSend: localExtSendSpy,
        imConnectorManager: {
          resolveGmailConnector: () => ({
            triggerConfig: { enabled: true, triggerId: "t1" },
            getAccountEmail: () => "bot@example.com",
            resolveOutboundTarget: () => ({
              ok: true,
              target: { to: ["a@example.com"], cc: [], bcc: [], subject: "Re: hi" },
            }),
            canAutoSendTo: () => true,
            sendDirect: sendDirectSpy,
          }),
        } as never,
        emailRateLimiter: new EmailOutboundRateLimiter(),
        botWriteFence: fence,
        writeFenceToken: extToken2,
        extFiltered: {
          body: Buffer.from("{}"),
          externalRef: "ext_gm_msg123",
          text: "reply body",
          attachments: [],
        },
        emitProxyRequestObservation: vi.fn(),
      });
      await vi.waitFor(() => expect(releaseExtPii).toBeTypeOf("function"));
      epoch += 1;
      releaseExtPii();
      expect(await extMailDone).toBe(true);
      expect(extCap2.getStatus()).toBe(403);
      expect(extCap2.getBody().code).toBe("bot_inactive");
      expect(sendDirectSpy).not.toHaveBeenCalled();

      // 4c. R2 P2-3: local_first machineDiscoverModels fenced AFTER readBoundedJsonBody -> 403, 0 handler/obs calls!
      const discoverSpy = vi.fn();
      const discoverObsSpy = vi.fn();
      const discPath = "/api/community/machines/cm_1/discover-models";
      const discMatched = matchProxyRoute("POST", discPath, discPath)!;
      const discToken = fence.capture("bot_fenced");
      const discReq = makePausedReq("POST", discPath, "{}", "Bearer v_tok");
      const discCap = makeCapturedRes();
      const discDone = tryHandleLocalFirstRoute({
        req: discReq.req as unknown as IncomingMessage,
        res: discCap.res as unknown as ServerResponse,
        method: "POST",
        pathname: discPath,
        requestUrl: new URL(`http://127.0.0.1${discPath}`),
        matched: discMatched,
        reg: makeReg("bot_fenced"),
        broker: liveBroker as unknown as CredentialBroker,
        upstream: new URL("http://127.0.0.1:1"),
        upstreamClient: {} as never,
        upstreamAgent: {} as never,
        upstreamTimeoutMs: 5_000,
        selfMachineId: "cm_1",
        machineService: { handleMachineDiscoverModels: discoverSpy } as never,
        selfUploads: undefined,
        localExternalSend: undefined,
        emailRateLimiter: new EmailOutboundRateLimiter(),
        botWriteFence: fence,
        writeFenceToken: discToken,
        extFiltered: undefined,
        emitProxyRequestObservation: discoverObsSpy,
      });
      await Promise.resolve();
      epoch += 1;
      discReq.releaseBody();
      expect(await discDone).toBe(true);
      expect(discCap.getStatus()).toBe(403);
      expect(discCap.getBody().code).toBe("bot_inactive");
      expect(discoverSpy).not.toHaveBeenCalled();
      expect(discoverObsSpy).not.toHaveBeenCalled();

      // 5. P1-2: Pre-switch write fence blocks ALL non-GET local_only routes (incl. body-less recover/delete/stop
      //    and memoryCommit) while stopped, without blocking read-only GET routes.
      const recoverSpy = vi.fn();
      const deleteSpy = vi.fn();
      const commitSpy = vi.fn(() => ({ no: 1, reset: false }));
      const addedForFence = localTriggers.add("bot_fenced", {
        name: "Stop/Delete fence",
        intervalSec: 60,
        source: "export default () => ({ fire: false });",
        start: false,
      });
      const stoppedFence = {
        capture: (botId: string) => ({ botId, lifecycleEpoch: epoch }),
        check: (_t: { botId: string; lifecycleEpoch: number }, opts?: { requireNotStopped?: boolean }) =>
          (opts?.requireNotStopped ? ("stopped" as const) : ("ok" as const)),
      };
      for (const [method, pathname] of [
        ["POST", "/__alook/local/clones/Bot%230001%231111/recover"],
        ["DELETE", "/__alook/local/clones/Bot%230001%231111"],
        ["POST", `/__alook/local/triggers/${addedForFence.id}/stop`],
        ["DELETE", `/__alook/local/triggers/${addedForFence.id}`],
        ["POST", LOCAL_MEMORY_COMMIT_PATH],
      ] as const) {
        const blocked = runRoute({
          method,
          pathname,
          payload: "",
          agentId: "bot_fenced",
          broker: liveBroker,
          botWriteFence: stoppedFence,
          memoryCommit: commitSpy,
          clonesService: { recover: recoverSpy, delete: deleteSpy },
        });
        await blocked.done;
        expect(blocked.cap.getStatus()).toBe(403);
        expect(blocked.cap.getBody().code).toBe("bot_inactive");
      }
      expect(recoverSpy).not.toHaveBeenCalled();
      expect(deleteSpy).not.toHaveBeenCalled();
      expect(commitSpy).not.toHaveBeenCalled();

      // Mid-body memoryCommit fence: bot stopped while streaming commit JSON -> 403, memoryCommit not called.
      const commitMidBody = runRoute({
        method: "POST",
        pathname: LOCAL_MEMORY_COMMIT_PATH,
        payload: JSON.stringify({ log: "hello", reset: false }),
        agentId: "bot_fenced",
        broker: liveBroker,
        botWriteFence: fence,
        memoryCommit: commitSpy,
      });
      await Promise.resolve();
      epoch += 1;
      commitMidBody.releaseBody();
      await commitMidBody.done;
      expect(commitMidBody.cap.getStatus()).toBe(403);
      expect(commitMidBody.cap.getBody().code).toBe("bot_inactive");
      expect(commitSpy).not.toHaveBeenCalled();

      // GET local_only route remains allowed even when stoppedFence returns "stopped".
      const getAllowed = runRoute({
        method: "GET",
        pathname: "/__alook/local/triggers",
        payload: "",
        agentId: "bot_fenced",
        broker: liveBroker,
        botWriteFence: stoppedFence,
      });
      await getAllowed.done;
      expect(getAllowed.cap.getStatus()).toBe(200);

      // Round 13 P1-2: mid-localExternalSend agent:stop trips passed isWriteAlive() -> 403 bot_inactive.
      const extTokenMid = fence.capture("bot_fenced");
      let sawAliveBefore = false;
      let sawAliveAfter = true;
      const extCapMid = makeCapturedRes();
      const handledMid = await tryHandleLocalFirstRoute({
        req: { headers: { authorization: "Bearer v_tok" } } as unknown as IncomingMessage,
        res: extCapMid.res as unknown as ServerResponse,
        method: "POST",
        pathname: "/api/community/messages/external-send",
        requestUrl: new URL("http://127.0.0.1/api/community/messages/external-send"),
        matched: extMatched,
        reg: makeReg("bot_fenced"),
        broker: liveBroker as unknown as CredentialBroker,
        upstream: new URL("http://127.0.0.1:1"),
        upstreamClient: {} as never,
        upstreamAgent: {} as never,
        upstreamTimeoutMs: 5_000,
        selfMachineId: "cm_1",
        machineService: undefined,
        selfUploads: undefined,
        localExternalSend: async (_input, opts) => {
          sawAliveBefore = opts?.isWriteAlive?.() ?? false;
          epoch += 1;
          sawAliveAfter = opts?.isWriteAlive?.() ?? true;
          return { ok: false, status: 403, error: "stopped" };
        },
        emailRateLimiter: new EmailOutboundRateLimiter(),
        botWriteFence: fence,
        writeFenceToken: extTokenMid,
        extFiltered: {
          body: Buffer.from("{}"),
          externalRef: "ext_wx_mid",
          text: "hi mid",
          attachments: [],
        },
        emitProxyRequestObservation: vi.fn(),
      });
      expect(handledMid).toBe(true);
      expect(sawAliveBefore).toBe(true);
      expect(sawAliveAfter).toBe(false);
      expect(extCapMid.getStatus()).toBe(403);
      expect(extCapMid.getBody().code).toBe("bot_inactive");

      // Round 13 R2 P2-2: post-fence throw inside localExternalSend returns 403 bot_inactive (not 502).
      const extTokenThrow = fence.capture("bot_fenced");
      const extCapThrow = makeCapturedRes();
      const handledThrow = await tryHandleLocalFirstRoute({
        req: { headers: { authorization: "Bearer v_tok" } } as unknown as IncomingMessage,
        res: extCapThrow.res as unknown as ServerResponse,
        method: "POST",
        pathname: "/api/community/messages/external-send",
        requestUrl: new URL("http://127.0.0.1/api/community/messages/external-send"),
        matched: extMatched,
        reg: makeReg("bot_fenced"),
        broker: liveBroker as unknown as CredentialBroker,
        upstream: new URL("http://127.0.0.1:1"),
        upstreamClient: {} as never,
        upstreamAgent: {} as never,
        upstreamTimeoutMs: 5_000,
        selfMachineId: "cm_1",
        machineService: undefined,
        selfUploads: undefined,
        localExternalSend: async () => {
          epoch += 1;
          throw new Error("aborted mid-send");
        },
        emailRateLimiter: new EmailOutboundRateLimiter(),
        botWriteFence: fence,
        writeFenceToken: extTokenThrow,
        extFiltered: {
          body: Buffer.from("{}"),
          externalRef: "ext_wx_throw",
          text: "hi throw",
          attachments: [],
        },
        emitProxyRequestObservation: vi.fn(),
      });
      expect(handledThrow).toBe(true);
      expect(extCapThrow.getStatus()).toBe(403);
      expect(extCapThrow.getBody().code).toBe("bot_inactive");
    } finally {
      await localTriggers.stopAll();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
