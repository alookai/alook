import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import type * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalMachineService } from "../daemon/local-machine-service.js";
import type { DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import { LocalTriggerError } from "../triggers/types.js";
import { CredentialBroker } from "./credential-broker.js";
import { startCredentialProxy } from "./credential-proxy.js";
import { LocalCapabilityHost } from "./local-capability-host.js";
import {
  LOCAL_COMPUTER_PATH,
  LOCAL_MAIL_PATH,
  LOCAL_MEMORY_COMMIT_PATH,
  LOCAL_PII_PATH,
  LOCAL_TRIGGERS_PATH,
} from "./local-paths.js";
import {
  createRequestAbortSignal,
  handleEnvelopeError,
  LocalHttpError,
  readLocalJsonBody,
  readLocalRawBody,
  writeJson,
} from "./proxy-body-helpers.js";
import { matchProxyRoute, PROXY_ROUTE_TABLE } from "./route-policy.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()!();
});

function makeReq(
  body: string | Buffer | null,
  headers: Record<string, string | string[]> = {},
): http.IncomingMessage {
  const stream = body === null
    ? new PassThrough()
    : Readable.from([typeof body === "string" ? Buffer.from(body, "utf8") : body]);
  return Object.assign(stream, { headers }) as unknown as http.IncomingMessage;
}

function makeRes() {
  let status = 0;
  let payload = "";
  const emitter = new EventEmitter();
  const res = Object.assign(emitter, {
    destroyed: false,
    writableEnded: false,
    headersSent: false,
    writeHead: vi.fn((code: number) => {
      status = code;
      res.headersSent = true;
      return res;
    }),
    end: vi.fn((chunk?: string | Buffer) => {
      if (chunk !== undefined) payload += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      res.writableEnded = true;
      return res;
    }),
    destroy: vi.fn(() => {
      res.destroyed = true;
      return res;
    }),
  });
  return {
    res: res as unknown as http.ServerResponse,
    raw: res,
    getStatus: () => status,
    getJson: () => JSON.parse(payload) as Record<string, unknown>,
  };
}

describe("proxy-body-helpers local HTTP envelope", () => {
  it("reads raw and JSON bodies with BOM stripping, allowEmpty, 413, 415, and 400 validation", async () => {
    const raw = await readLocalRawBody(makeReq("hello"), { maxBytes: 16, rejectEncoded: true });
    expect(raw.toString("utf8")).toBe("hello");

    await expect(
      readLocalRawBody(makeReq("hello", { "content-encoding": "gzip" }), { maxBytes: 16, rejectEncoded: true }),
    ).rejects.toMatchObject({ status: 415, code: "unsupported_media_type" });

    await expect(
      readLocalRawBody(makeReq("hello", { "content-encoding": ["br"] }), { maxBytes: 16, rejectEncoded: true }),
    ).rejects.toMatchObject({ status: 415, code: "unsupported_media_type" });

    const identity = await readLocalRawBody(
      makeReq("ok", { "content-encoding": "identity" }),
      { maxBytes: 16, rejectEncoded: true },
    );
    expect(identity.toString("utf8")).toBe("ok");

    await expect(
      readLocalRawBody(makeReq("0123456789", { "content-length": "100" }), { maxBytes: 8 }),
    ).rejects.toMatchObject({ status: 413, code: "payload_too_large" });

    await expect(
      readLocalRawBody(makeReq("0123456789"), { maxBytes: 8 }),
    ).rejects.toMatchObject({ status: 413, code: "payload_too_large" });

    const abortedStream = new PassThrough();
    const abortedPromise = readLocalRawBody(
      Object.assign(abortedStream, { headers: {} }) as unknown as http.IncomingMessage,
      { maxBytes: 64 },
    );
    abortedStream.emit("aborted");
    await expect(abortedPromise).rejects.toMatchObject({ status: 400, code: "request_aborted" });

    const closedStream = new PassThrough();
    const closedPromise = readLocalRawBody(
      Object.assign(closedStream, { headers: {} }) as unknown as http.IncomingMessage,
      { maxBytes: 64 },
    );
    closedStream.emit("close");
    await expect(closedPromise).rejects.toMatchObject({ status: 400, code: "request_aborted" });

    const bomPayload = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"a":1}', "utf8")]);
    expect(
      await readLocalJsonBody(makeReq(bomPayload), { maxBytes: 64, rejectEncoded: true }),
    ).toEqual({ a: 1 });

    expect(await readLocalJsonBody(makeReq(""), { maxBytes: 64, allowEmpty: true })).toEqual({});
    await expect(readLocalJsonBody(makeReq(""), { maxBytes: 64, allowEmpty: false })).rejects.toMatchObject({
      status: 400,
      code: "invalid_json",
    });
    await expect(readLocalJsonBody(makeReq("{bad"), { maxBytes: 64 })).rejects.toMatchObject({
      status: 400,
      code: "invalid_json",
    });
    await expect(readLocalJsonBody(makeReq("[1,2]"), { maxBytes: 64 })).rejects.toMatchObject({
      status: 400,
      code: "invalid_json",
    });
  });

  it("guards writeJson against destroyed/ended/headersSent responses and handles structured errors", () => {
    const ok = makeRes();
    writeJson(ok.res, 200, { ok: true });
    expect(ok.getStatus()).toBe(200);
    expect(ok.getJson()).toEqual({ ok: true });

    writeJson(ok.res, 500, { ignored: true });
    expect(ok.raw.writeHead).toHaveBeenCalledTimes(1);

    const destroyed = makeRes();
    destroyed.raw.destroyed = true;
    writeJson(destroyed.res, 200, { nope: true });
    expect(destroyed.raw.writeHead).not.toHaveBeenCalled();

    const aborted = makeRes();
    expect(handleEnvelopeError(aborted.res, new LocalHttpError(400, "request_aborted", "aborted"))).toBe(true);
    expect(aborted.raw.destroy).toHaveBeenCalledTimes(1);

    const hinted = makeRes();
    const bigErr = new LocalHttpError(413, "payload_too_large", "too big", "shrink");
    expect(handleEnvelopeError(hinted.res, bigErr)).toBe(true);
    expect(hinted.getStatus()).toBe(413);
    expect(hinted.getJson()).toEqual({ error: "too big", code: "payload_too_large", hint: "shrink" });

    const trigErrRes = makeRes();
    const trigErr = new LocalTriggerError("invalid_argument", 400, "bad field", "fix it");
    expect(handleEnvelopeError(trigErrRes.res, trigErr)).toBe(true);
    expect(trigErrRes.getStatus()).toBe(400);
    expect(trigErrRes.getJson()).toEqual({ error: "bad field", code: "invalid_argument", hint: "fix it" });

    expect(handleEnvelopeError(destroyed.res, new LocalHttpError(400, "bad", "bad"))).toBe(true);
    expect(handleEnvelopeError(ok.res, new Error("other"))).toBe(false);
  });

  it("aborts request signal only on premature close and removes close listener on dispose", () => {
    const r1 = makeRes();
    const a1 = createRequestAbortSignal(r1.res);
    expect(r1.raw.listenerCount("close")).toBe(1);
    r1.raw.emit("close");
    expect(a1.signal.aborted).toBe(true);
    a1.dispose();
    expect(r1.raw.listenerCount("close")).toBe(0);

    const r2 = makeRes();
    const a2 = createRequestAbortSignal(r2.res);
    r2.raw.writableEnded = true;
    r2.raw.emit("close");
    expect(a2.signal.aborted).toBe(false);
    a2.dispose();
    expect(r2.raw.listenerCount("close")).toBe(0);
  });
});

describe("LocalCapabilityHost & unified local proxy boundary", () => {
  it("enforces duplicate route guard, unknown local fallback, and exhaustive route metadata", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-cap-host-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1", voucherDir: path.join(dir, "v") });
    const host = new LocalCapabilityHost({ broker });
    const route = {
      id: "local.test.demo",
      body: { kind: "none" as const },
      handler: () => ({ status: 200, body: { ok: true } }),
    };
    host.register(route);
    expect(() => host.register(route)).toThrow(/Duplicate local capability route id/);

    const cap = makeRes();
    await host.handleLocalOnly({
      req: makeReq(""),
      res: cap.res,
      method: "GET",
      pathname: "/__alook/local/missing",
      requestUrl: new URL("http://127.0.0.1/__alook/local/missing"),
      matched: { spec: { id: "local.missing", locality: { kind: "local_only" } }, params: {} } as never,
    });
    expect(cap.getStatus()).toBe(404);

    // Malformed percent encoding in path param decodes safely without throwing
    const badParam = matchProxyRoute("GET", `${LOCAL_MAIL_PATH}/messages/%E0%A4%A`);
    expect(badParam?.params.mailRef).toBe("%E0%A4%A");

    // Every local_only and local_first route in PROXY_ROUTE_TABLE declares explicit audience + pii policy
    const localRoutes = PROXY_ROUTE_TABLE.filter(
      (spec) => spec.locality.kind === "local_only" || spec.locality.kind === "local_first",
    );
    expect(localRoutes.length).toBe(28);
    for (const spec of localRoutes) {
      expect(["main_only", "main_and_clone"]).toContain(spec.audience);
      expect(spec.localPiiPolicy, `missing localPiiPolicy on ${spec.id}`).toBeDefined();
    }
  });

  it("enforces capabilityResolver, exactUrl 405, 413/422 errors, preCheck order, and real mail telemetry", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-cap-live-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1", voucherDir: path.join(dir, "v") });
    const main = broker.mint("bot_main", "l_main", ["read", "send"], "rk_main");
    const clone = broker.mintClone("bot_main", "bot_main_1111", "rk_main", ["read", "send"]);
    const telemetryEvents: DaemonOpEvent[] = [];
    const observedRequests: string[] = [];
    let requireAdminOnTriggers = false;

    const machineService = new LocalMachineService({
      machineId: "cm_self",
      runtimeReport: [{ id: "codex-cli", status: "healthy" }],
    });
    const proxy = await startCredentialProxy(broker, {
      capabilityResolver: (method, pathname) =>
        requireAdminOnTriggers && pathname.startsWith(LOCAL_TRIGGERS_PATH)
          ? "admin_only"
          : matchProxyRoute(method, pathname, pathname)?.capability,
      onProxyRequest: (_agentId, method, pathname) => observedRequests.push(`${method} ${pathname}`),
      localServices: {
        machineId: "cm_self",
        machine: machineService,
        pii: {
          filterWithResult: async (_b, text) => ({ text, triggeredFilters: [] }),
          local: async () => ({ revision: 1, plugins: [] }),
        },
        imConnectorManager: {
          listEmailAccounts: () => {
            throw new Error("ETIMEDOUT imap socket");
          },
          resolveGmailConnector: () => null,
        } as never,
      },
      onOpTelemetry: (ev) => telemetryEvents.push(ev),
    });
    cleanups.push(() => proxy.close());

    const readJson = async (res: Response) => (await res.json()) as Record<string, unknown>;

    // 1. Pre-auth 405 on exactUrl routes even without bearer voucher
    for (const [method, url] of [
      ["GET", LOCAL_MEMORY_COMMIT_PATH],
      ["POST", `${LOCAL_MEMORY_COMMIT_PATH}?extra=1`],
      ["GET", LOCAL_COMPUTER_PATH],
      ["POST", `${LOCAL_COMPUTER_PATH}?bad=1`],
    ] as const) {
      const res = await fetch(`${proxy.url}${url}`, { method });
      expect(res.status, `${method} ${url}`).toBe(405);
      expect((await readJson(res)).code).toBe("method_not_allowed");
    }

    // 2. capabilityResolver is enforced on local routes
    requireAdminOnTriggers = true;
    const capDenied = await fetch(`${proxy.url}${LOCAL_TRIGGERS_PATH}`, {
      headers: { authorization: `Bearer ${main.voucher}` },
    });
    expect(capDenied.status).toBe(403);
    expect((await readJson(capDenied)).code).toBe("capability_denied");
    requireAdminOnTriggers = false;

    // 3. preCheck short-circuits 503 BEFORE body parsing when service is unavailable
    const trigUnavailable = await fetch(`${proxy.url}${LOCAL_TRIGGERS_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${main.voucher}`, "content-type": "application/json" },
      body: "{malformed",
    });
    expect(trigUnavailable.status).toBe(503);
    expect((await readJson(trigUnavailable)).code).toBe("trigger_unavailable");

    // 4. main_only vs main_and_clone audience enforcement
    const clonePii = await fetch(`${proxy.url}${LOCAL_PII_PATH}`, {
      headers: { authorization: `Bearer ${clone.voucher}` },
    });
    expect(clonePii.status).toBe(403);
    expect((await readJson(clonePii)).code).toBe("main_only_denied");

    const cloneMachineInfo = await fetch(`${proxy.url}/api/community/machines/cm_self`, {
      headers: { authorization: `Bearer ${clone.voucher}` },
    });
    expect(cloneMachineInfo.status).toBe(200);

    // 5. Oversized JSON bodies return proper 413 payload_too_large
    const bigMail = JSON.stringify({ to: ["a@example.com"], subject: "big", text: "x".repeat(140 * 1024) });
    for (const mailPath of [`${LOCAL_MAIL_PATH}/send`, `${LOCAL_MAIL_PATH}/drafts`]) {
      const res = await fetch(`${proxy.url}${mailPath}`, {
        method: "POST",
        headers: { authorization: `Bearer ${main.voucher}`, "content-type": "application/json" },
        body: bigMail,
      });
      expect(res.status, mailPath).toBe(413);
      expect((await readJson(res)).code).toBe("payload_too_large");
    }

    const bigDiscover = await fetch(`${proxy.url}/api/community/machines/cm_self/discover-models`, {
      method: "POST",
      headers: { authorization: `Bearer ${main.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ requestId: "r1", runtimeId: "codex-cli", pad: "x".repeat(5 * 1024) }),
    });
    expect(bigDiscover.status).toBe(413);
    expect((await readJson(bigDiscover)).code).toBe("payload_too_large");

    // 6. local.pii preserves 422 PII_INVALID_REQUEST on non-JSON content-type (10s readJson path)
    const badCt = await fetch(`${proxy.url}${LOCAL_PII_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${main.voucher}`, "content-type": "text/plain" },
      body: JSON.stringify({ action: "list" }),
    });
    expect(badCt.status).toBe(422);
    expect((await readJson(badCt)).code).toBe("PII_INVALID_REQUEST");

    // 7. Real PR #3209 mail GET telemetry hook fires through LocalCapabilityHost
    const mailErr = await fetch(`${proxy.url}${LOCAL_MAIL_PATH}/accounts`, {
      headers: { authorization: `Bearer ${main.voucher}` },
    });
    expect(mailErr.status).toBe(502);
    expect(telemetryEvents).toContainEqual(
      expect.objectContaining({ name: "daemon.im", surface: "gmail", target: "poll", outcome: "error" }),
    );

    // 8. preCheck on machines.discoverModels without machineService skips onProxyRequest
    const bareProxy = await startCredentialProxy(broker, {
      onProxyRequest: (_agentId, method, pathname) => observedRequests.push(`bare:${method} ${pathname}`),
    });
    cleanups.push(() => bareProxy.close());
    const noMachine = await fetch(`${bareProxy.url}/api/community/machines/self/discover-models`, {
      method: "POST",
      headers: { authorization: `Bearer ${main.voucher}`, "content-type": "application/json" },
      body: "{bad",
    });
    expect(noMachine.status).toBe(400);
    expect((await readJson(noMachine)).code).toBe("MACHINE_REQUIRED");
    expect(observedRequests.some((entry) => entry.startsWith("bare:"))).toBe(false);
  });
});
