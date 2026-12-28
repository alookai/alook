import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CredentialBroker, type InternalRegistration } from "./credential-broker.js";
import { startCredentialProxy } from "./credential-proxy.js";
import { LOCAL_TRIGGERS_PATH } from "./local-paths.js";
import { handleLocalTriggersRoute } from "./proxy-local-triggers.js";
import type { MatchedProxyRoute } from "./route-policy.js";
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
});
